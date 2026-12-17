// Formal Quint protocol model for Express Bug Merge + Ordered Multi-Repo 2PL
// Aligns with mouriya-devops/merge-queue + tally (gh-contract & conductor).
//
// Models:
//   - Multi-repo ordered 2PL (RepoA < RepoB) with preparing + processing locks
//   - Shared environment resource (soroic:acceptance) with paused_for_resource keeping 2PL locks
//   - Runtime cross-repo bug discovery (Topo A: paused_for_resource + shared res;
//     Topo B: low-order 2PL lock -> high-order 2PL lock -> reverse cross-repo bug)
//   - Lock-free ExpressBug verification (u0 binding) and Tier-0 preemption:
//       * Path 1 (requireChecks = false): synchronous in-place preemption without
//         dropping inFlight's processing lock, atomically rebasing inFlight onto new mainTip
//       * Path 2 (requireChecks = true): asynchronous yield to Tier-1 (wasProcessing +
//         preparing + ready), ExpressBug runs checks and merges, Tier-1 restores before Tier-2
//         without causing high-order 2PL lock release
//   - Zero-context patch-id (u0) conservation and eviction/replay recovery loop
//
// Run commands:
//   bunx --bun @informalsystems/quint typecheck spec/express_merge_2pl.qnt
//   bunx --bun @informalsystems/quint run spec/express_merge_2pl.qnt --max-samples=10000 --invariant=inv_AtMostOneProcessingPerRepo
//   bunx --bun @informalsystems/quint run spec/express_merge_2pl.qnt --max-samples=10000 --invariant=inv_MainLinearizableAndU0Sound
//   bunx --bun @informalsystems/quint run spec/express_merge_2pl.qnt --max-samples=10000 --invariant=inv_Preempted2PLNeverOrphaned
//   bunx --bun @informalsystems/quint run spec/express_merge_2pl.qnt --max-samples=10000 --invariant=inv_NoBugDeadlock
//   bunx --bun @informalsystems/quint run spec/express_merge_2pl.qnt --max-samples=10000 --invariant='not(witness_SyncExpressPreemptsPausedPreparingAndRebasesHolder)'
//   bunx --bun @informalsystems/quint run spec/express_merge_2pl.qnt --max-samples=10000 --invariant='not(witness_AsyncExpressYieldsAndRestores2PL)'
//   bunx --bun @informalsystems/quint run spec/express_merge_2pl.qnt --max-samples=10000 --invariant='not(witness_U0ChangedEvictsAndReplaysBeforeMerge)'

module express_merge_2pl {

  // =========================================================================
  // Types & Constants
  // =========================================================================

  type Repo = str
  type CommitId = int
  type PatchId = int
  type PrId = str
  type AgendaId = str
  type Label = str

  type PrKind =
    | Regular2PL
    | ExpressBug

  type PrStatus =
    | Open
    | Merged
    | Evicted

  type PrRecord = {
    repo: Repo,
    agenda: AgendaId,
    baseCommit: CommitId,
    headCommit: CommitId,
    u0: PatchId,
    u0Verified: PatchId,
    labels: Set[Label],
    kind: PrKind,
    status: PrStatus,
    wasProcessing: bool,
    requireChecks: bool,
    readyOrder: int,
    checksPassed: bool,
    hasConflict: bool,
    evictCount: int,
    evictedForU0Change: bool,
    replayedAfterU0Evict: bool,
  }

  type AgendaRecord = {
    kind: PrKind,
    repos: List[Repo],
    active: bool,
    waitingExternal: Set[AgendaId],
    holdingRes: bool,
    pausedForRes: bool,
    committed: bool,
  }

  type MergeRecord = {
    pr: PrId,
    repo: Repo,
    baseAtMerge: CommitId,
    mainTipBeforeMerge: CommitId,
    mainTipAfterMerge: CommitId,
    u0AtMerge: PatchId,
    u0VerifiedAtMerge: PatchId,
    checksSatisfied: bool,
  }

  pure val REPO_A: Repo = "RepoA"
  pure val REPO_B: Repo = "RepoB"
  pure val REPOS: Set[Repo] = Set(REPO_A, REPO_B)

  pure val L_READY: Label = "ready"
  pure val L_PREPARING: Label = "preparing"
  pure val L_PROCESSING: Label = "processing"
  pure val L_BUG: Label = "bug"
  pure val L_ACTION_REQUIRED: Label = "action_required"

  pure val A_MULTI: AgendaId = "A_multi"   // Regular2PL spanning [RepoA, RepoB]
  pure val A_REGA2: AgendaId = "A_regA2"   // Regular2PL on [RepoA] (Tier-2 bystander / Topo A paused holder)
  pure val A_REGB: AgendaId = "A_regB"     // Regular2PL on [RepoB] (can hold res & discover RepoA bug)
  pure val A_BUGA: AgendaId = "A_bugA"     // ExpressBug on [RepoA] (standalone or runtime-discovered)
  pure val AGENDAS: Set[AgendaId] = Set(A_MULTI, A_REGA2, A_REGB, A_BUGA)

  pure val PR_MULTI_A: PrId = "PR_multi_A"
  pure val PR_MULTI_B: PrId = "PR_multi_B"
  pure val PR_REGA2: PrId = "PR_regA2"
  pure val PR_REGB: PrId = "PR_regB"
  pure val PR_BUGA: PrId = "PR_bugA"
  pure val PRS: Set[PrId] = Set(PR_MULTI_A, PR_MULTI_B, PR_REGA2, PR_REGB, PR_BUGA)

  pure val MAX_EVICT_ATTEMPTS: int = 3

  // =========================================================================
  // State Variables
  // =========================================================================

  var mainTip: Repo -> CommitId
  var repoRequireChecks: Repo -> bool
  var prState: PrId -> PrRecord
  var agendaState: AgendaId -> AgendaRecord
  var clock: int
  var mergeLog: List[MergeRecord]

  // Audit flags for invariants and reachability witnesses
  var tier2JumpedTier1: bool
  var syncPreemptedPausedAndRebased: bool
  var asyncYieldedPrs: Set[PrId]
  var asyncRestored2PL: bool

  // =========================================================================
  // Pure Helpers & Queue Tier Classification
  // =========================================================================

  pure def isTier0(pr: PrRecord): bool =
    pr.status == Open and
    L_BUG.in(pr.labels) and
    L_READY.in(pr.labels) and
    not(L_PREPARING.in(pr.labels))

  pure def isTier1Waiting(pr: PrRecord): bool =
    pr.status == Open and
    pr.wasProcessing and
    L_PREPARING.in(pr.labels) and
    L_READY.in(pr.labels) and
    not(L_PROCESSING.in(pr.labels))

  pure def isTier2Waiting(pr: PrRecord): bool =
    pr.status == Open and
    L_READY.in(pr.labels) and
    not(L_PROCESSING.in(pr.labels)) and
    not(isTier0(pr)) and
    not(isTier1Waiting(pr))

  def prsOfAgenda(a: AgendaId): Set[PrId] =
    PRS.filter(p => prState.get(p).agenda == a)

  def inFlightPrs(r: Repo): Set[PrId] =
    PRS.filter(p =>
      val pr = prState.get(p)
      pr.repo == r and pr.status == Open and L_PROCESSING.in(pr.labels)
    )

  def tier0Candidates(r: Repo): Set[PrId] =
    PRS.filter(p =>
      val pr = prState.get(p)
      pr.repo == r and isTier0(pr) and not(L_PROCESSING.in(pr.labels))
    )

  def tier1Candidates(r: Repo): Set[PrId] =
    PRS.filter(p =>
      val pr = prState.get(p)
      pr.repo == r and isTier1Waiting(pr)
    )

  def tier2Candidates(r: Repo): Set[PrId] =
    PRS.filter(p =>
      val pr = prState.get(p)
      pr.repo == r and isTier2Waiting(pr)
    )

  def isEarliestReady(p: PrId, cands: Set[PrId]): bool =
    p.in(cands) and cands.forall(q => prState.get(p).readyOrder <= prState.get(q).readyOrder)

  def resFree: bool =
    AGENDAS.forall(a => not(agendaState.get(a).holdingRes))

  def allLocksHeldAndClean(a: AgendaId): bool =
    prsOfAgenda(a).forall(p =>
      val pr = prState.get(p)
      pr.status == Open and
      L_PROCESSING.in(pr.labels) and
      L_PREPARING.in(pr.labels) and
      L_READY.in(pr.labels) and
      not(pr.hasConflict) and
      pr.baseCommit == mainTip.get(pr.repo)
    )

  def lowerOrderReposHeld(a: AgendaId, targetRepo: Repo): bool =
    // Strict lexicographical 2PL order: RepoA must hold processing + preparing before RepoB
    if (targetRepo == REPO_B and a == A_MULTI) {
      val prA = prState.get(PR_MULTI_A)
      prA.status == Open and L_PROCESSING.in(prA.labels) and L_PREPARING.in(prA.labels)
    } else {
      true
    }

  def mkInitialPr(r: Repo, a: AgendaId, k: PrKind, reqChecks: bool): PrRecord = {
    repo: r,
    agenda: a,
    baseCommit: 0,
    headCommit: 1,
    u0: 1,
    u0Verified: 0,
    labels: if (k == ExpressBug) Set(L_BUG) else Set(),
    kind: k,
    status: Open,
    wasProcessing: false,
    requireChecks: reqChecks,
    readyOrder: 0,
    checksPassed: false,
    hasConflict: false,
    evictCount: 0,
    evictedForU0Change: false,
    replayedAfterU0Evict: false,
  }

  // =========================================================================
  // Initialization
  // =========================================================================

  action init = {
    nondet reqA = Set(false, true).oneOf()
    nondet reqB = Set(false, true).oneOf()
    nondet bugActiveAtStart = Set(false, true).oneOf()
    all {
      mainTip' = Map(REPO_A -> 0, REPO_B -> 0),
      repoRequireChecks' = Map(REPO_A -> reqA, REPO_B -> reqB),
      prState' = Map(
        PR_MULTI_A -> mkInitialPr(REPO_A, A_MULTI, Regular2PL, reqA),
        PR_MULTI_B -> mkInitialPr(REPO_B, A_MULTI, Regular2PL, reqB),
        PR_REGA2   -> mkInitialPr(REPO_A, A_REGA2, Regular2PL, reqA),
        PR_REGB    -> mkInitialPr(REPO_B, A_REGB, Regular2PL, reqB),
        PR_BUGA    -> mkInitialPr(REPO_A, A_BUGA, ExpressBug, reqA),
      ),
      agendaState' = Map(
        A_MULTI -> { kind: Regular2PL, repos: [REPO_A, REPO_B], active: true, waitingExternal: Set(), holdingRes: false, pausedForRes: false, committed: false },
        A_REGA2 -> { kind: Regular2PL, repos: [REPO_A],         active: true, waitingExternal: Set(), holdingRes: false, pausedForRes: false, committed: false },
        A_REGB  -> { kind: Regular2PL, repos: [REPO_B],         active: true, waitingExternal: Set(), holdingRes: false, pausedForRes: false, committed: false },
        A_BUGA  -> { kind: ExpressBug, repos: [REPO_A],         active: bugActiveAtStart, waitingExternal: Set(), holdingRes: false, pausedForRes: false, committed: false },
      ),
      clock' = 1,
      mergeLog' = [],
      tier2JumpedTier1' = false,
      syncPreemptedPausedAndRebased' = false,
      asyncYieldedPrs' = Set(),
      asyncRestored2PL' = false,
    }
  }

  // =========================================================================
  // Shared Action Guards (Reused by Actions and inv_NoBugDeadlock)
  // =========================================================================

  def guardExpressConflictFix(p: PrId): bool = {
    val pr = prState.get(p)
    val ag = agendaState.get(pr.agenda)
    pr.kind == ExpressBug and ag.active and pr.status == Evicted and pr.evictCount < MAX_EVICT_ATTEMPTS
  }

  def guardExpressVerify(p: PrId): bool = {
    val pr = prState.get(p)
    val ag = agendaState.get(pr.agenda)
    pr.kind == ExpressBug and ag.active and pr.status == Open and
    not(L_READY.in(pr.labels)) and not(L_PROCESSING.in(pr.labels)) and
    pr.u0 != pr.u0Verified
  }

  def guardExpressSubmitReady(p: PrId): bool = {
    val pr = prState.get(p)
    val ag = agendaState.get(pr.agenda)
    pr.kind == ExpressBug and ag.active and pr.status == Open and
    not(L_READY.in(pr.labels)) and not(L_PROCESSING.in(pr.labels)) and
    pr.u0 == pr.u0Verified
  }

  def guardDequeueIdle(r: Repo, p: PrId): bool = {
    val t0 = tier0Candidates(r)
    val t1 = tier1Candidates(r)
    val t2 = tier2Candidates(r)
    inFlightPrs(r) == Set() and (
      if (t0 != Set()) isEarliestReady(p, t0)
      else if (t1 != Set()) isEarliestReady(p, t1)
      else isEarliestReady(p, t2)
    )
  }

  def guardDequeueSyncPreempt(r: Repo, b: PrId, h: PrId): bool = {
    val hp = prState.get(h)
    not(repoRequireChecks.get(r)) and
    inFlightPrs(r) == Set(h) and
    L_PREPARING.in(hp.labels) and
    isEarliestReady(b, tier0Candidates(r))
  }

  def guardDequeueAsyncPreempt(r: Repo, b: PrId, h: PrId): bool = {
    val hp = prState.get(h)
    repoRequireChecks.get(r) and
    inFlightPrs(r) == Set(h) and
    L_PREPARING.in(hp.labels) and
    isEarliestReady(b, tier0Candidates(r))
  }

  def guardCommittedInFlightSync(r: Repo, p: PrId): bool = {
    val pr = prState.get(p)
    pr.repo == r and pr.status == Open and
    L_PROCESSING.in(pr.labels) and not(L_PREPARING.in(pr.labels)) and
    pr.baseCommit < mainTip.get(r)
  }

  def guardAsyncChecksComplete(p: PrId): bool = {
    val pr = prState.get(p)
    pr.status == Open and
    L_PROCESSING.in(pr.labels) and not(L_PREPARING.in(pr.labels)) and
    repoRequireChecks.get(pr.repo) and
    pr.baseCommit == mainTip.get(pr.repo) and
    not(pr.checksPassed)
  }

  def guardCommittedInFlightMerge(r: Repo, p: PrId): bool = {
    val pr = prState.get(p)
    pr.repo == r and pr.status == Open and
    L_PROCESSING.in(pr.labels) and not(L_PREPARING.in(pr.labels)) and
    pr.baseCommit == mainTip.get(r) and
    (not(repoRequireChecks.get(r)) or pr.checksPassed)
  }

  // =========================================================================
  // Actions: Regular 2PL Transactions
  // =========================================================================

  // Apply preparing + ready on the next repo in strict alphabetical 2PL order
  action regularApplyLock(a: AgendaId, p: PrId): bool = {
    val ag = agendaState.get(a)
    val pr = prState.get(p)
    all {
      ag.kind == Regular2PL,
      ag.active,
      not(ag.committed),
      ag.waitingExternal == Set(),
      not(ag.holdingRes),
      not(ag.pausedForRes),
      pr.agenda == a,
      pr.status == Open,
      not(L_READY.in(pr.labels)),
      not(L_PREPARING.in(pr.labels)),
      not(L_PROCESSING.in(pr.labels)),
      lowerOrderReposHeld(a, pr.repo),
      prState' = prState.set(p, {
        ...pr,
        labels: pr.labels.union(Set(L_PREPARING, L_READY)).exclude(Set(L_ACTION_REQUIRED)),
        readyOrder: clock,
        wasProcessing: false,
      }),
      clock' = clock + 1,
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Acquire shared soroic:acceptance resource once all 2PL locks are held & clean
  action regularAcquireRes(a: AgendaId): bool = {
    val ag = agendaState.get(a)
    all {
      ag.kind == Regular2PL,
      ag.active,
      not(ag.committed),
      ag.waitingExternal == Set(),
      not(ag.holdingRes),
      not(ag.pausedForRes),
      allLocksHeldAndClean(a),
      resFree,
      agendaState' = agendaState.set(a, { ...ag, holdingRes: true }),
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      prState' = prState,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Contention on soroic:acceptance -> enter paused_for_resource KEEPING processing + preparing locks!
  action regularPauseForRes(a: AgendaId): bool = {
    val ag = agendaState.get(a)
    all {
      ag.kind == Regular2PL,
      ag.active,
      not(ag.committed),
      ag.waitingExternal == Set(),
      not(ag.holdingRes),
      not(ag.pausedForRes),
      allLocksHeldAndClean(a),
      not(resFree),
      agendaState' = agendaState.set(a, { ...ag, pausedForRes: true }),
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      prState' = prState,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Resume from paused_for_resource once soroic:acceptance is free and locks are clean
  action regularResumeFromPause(a: AgendaId): bool = {
    val ag = agendaState.get(a)
    all {
      ag.kind == Regular2PL,
      ag.pausedForRes,
      ag.waitingExternal == Set(),
      allLocksHeldAndClean(a),
      resFree,
      agendaState' = agendaState.set(a, { ...ag, pausedForRes: false, holdingRes: true }),
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      prState' = prState,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Finish acceptance: bind u0Verified = u0 on all PRs of a and release soroic:acceptance
  action regularVerifyAndReleaseRes(a: AgendaId): bool = {
    val ag = agendaState.get(a)
    val myPrs = prsOfAgenda(a)
    all {
      ag.kind == Regular2PL,
      ag.holdingRes,
      ag.waitingExternal == Set(),
      allLocksHeldAndClean(a),
      agendaState' = agendaState.set(a, { ...ag, holdingRes: false }),
      prState' = myPrs.fold(prState, (m, p) => {
        val pr = m.get(p)
        m.set(p, { ...pr, u0Verified: pr.u0 })
      }),
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // In-place conflict resolution while holding processing + preparing (after auto-rebase conflict)
  action regularInPlaceConflictFix(a: AgendaId, p: PrId): bool = {
    val ag = agendaState.get(a)
    val pr = prState.get(p)
    val tip = mainTip.get(pr.repo)
    all {
      ag.kind == Regular2PL,
      ag.waitingExternal == Set(),
      pr.agenda == a,
      pr.status == Open,
      L_PROCESSING.in(pr.labels),
      L_PREPARING.in(pr.labels),
      pr.hasConflict,
      prState' = prState.set(p, {
        ...pr,
        baseCommit: tip,
        headCommit: pr.headCommit + 1,
        u0: pr.u0 + 1,
        hasConflict: false,
      }),
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Runtime cross-repo bug discovery by A_regB -> spawns A_bugA on RepoA.
  // Nondeterministically either keeps RepoB lock & resource (worst-case Topo A/B deadlock stress)
  // or releases its own uncommitted RepoB lock while waiting for A_bugA.
  action regularDiscoverCrossRepoBug: bool = {
    val agB = agendaState.get(A_REGB)
    val agBug = agendaState.get(A_BUGA)
    val prB = prState.get(PR_REGB)
    val prBug = prState.get(PR_BUGA)
    nondet releaseOwnLock = Set(false, true).oneOf()
    all {
      agB.active,
      not(agB.committed),
      agB.waitingExternal == Set(),
      prB.status == Open,
      L_PROCESSING.in(prB.labels),
      L_PREPARING.in(prB.labels),
      not(agBug.active),
      agendaState' = agendaState
        .set(A_BUGA, { ...agBug, active: true })
        .set(A_REGB, {
          ...agB,
          waitingExternal: agB.waitingExternal.union(Set(A_BUGA)),
          holdingRes: if (releaseOwnLock) false else agB.holdingRes,
        }),
      prState' =
        val updatedBug = prState.set(PR_BUGA, { ...prBug, baseCommit: mainTip.get(REPO_A) })
        if (releaseOwnLock) {
          updatedBug.set(PR_REGB, {
            ...prB,
            labels: Set(),
            wasProcessing: false,
            hasConflict: false,
          })
        } else {
          updatedBug
        },
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Clear waitingExternal once all awaited external ExpressBug agendas have merged
  action regularClearExternalWait(a: AgendaId): bool = {
    val ag = agendaState.get(a)
    all {
      ag.waitingExternal != Set(),
      ag.waitingExternal.forall(ext =>
        prsOfAgenda(ext).forall(p => prState.get(p).status == Merged)
      ),
      agendaState' = agendaState.set(a, { ...ag, waitingExternal: Set() }),
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      prState' = prState,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Commit 2PL transaction: remove preparing label once all PRs hold lock and u0 == u0Verified
  action regularCommitPreparing(a: AgendaId): bool = {
    val ag = agendaState.get(a)
    val myPrs = prsOfAgenda(a)
    all {
      ag.kind == Regular2PL,
      ag.active,
      not(ag.committed),
      ag.waitingExternal == Set(),
      not(ag.holdingRes),
      not(ag.pausedForRes),
      myPrs.forall(p => {
        val pr = prState.get(p)
        pr.status == Open and
        L_PROCESSING.in(pr.labels) and
        L_PREPARING.in(pr.labels) and
        L_READY.in(pr.labels) and
        not(pr.hasConflict) and
        pr.u0 == pr.u0Verified
      }),
      agendaState' = agendaState.set(a, { ...ag, committed: true }),
      prState' = myPrs.fold(prState, (m, p) => {
        val pr = m.get(p)
        m.set(p, {
          ...pr,
          labels: pr.labels.exclude(Set(L_PREPARING)),
          wasProcessing: false,
          checksPassed: false,
        })
      }),
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Committed Regular2PL PR evicted (conflict / patch_changed / checks_failed) -> conflict_fix & rebase
  action regularEvictedConflictFix(p: PrId): bool = {
    val pr = prState.get(p)
    val tip = mainTip.get(pr.repo)
    all {
      pr.kind == Regular2PL,
      pr.status == Evicted,
      pr.evictCount < MAX_EVICT_ATTEMPTS,
      prState' = prState.set(p, {
        ...pr,
        status: Open,
        baseCommit: tip,
        headCommit: pr.headCommit + 1,
        u0: pr.u0 + 1,
        labels: pr.labels.exclude(Set(L_ACTION_REQUIRED)),
        evictCount: 0,
        checksPassed: false,
        hasConflict: false,
      }),
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Committed Regular2PL PR after eviction recovery -> replay evidence & re-queue
  action regularEvictedReplayAndRequeue(p: PrId): bool = {
    val pr = prState.get(p)
    val ag = agendaState.get(pr.agenda)
    all {
      pr.kind == Regular2PL,
      ag.committed,
      pr.status == Open,
      not(L_READY.in(pr.labels)),
      not(L_PROCESSING.in(pr.labels)),
      not(L_PREPARING.in(pr.labels)),
      prState' = prState.set(p, {
        ...pr,
        u0Verified: pr.u0,
        replayedAfterU0Evict: pr.replayedAfterU0Evict or pr.evictedForU0Change,
        labels: pr.labels.union(Set(L_READY)).exclude(Set(L_ACTION_REQUIRED)),
        readyOrder: clock,
        checksPassed: false,
      }),
      clock' = clock + 1,
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // =========================================================================
  // Actions: ExpressBug (Lock-Free Preparation & Eviction Recovery)
  // =========================================================================

  action expressVerifyEvidence(p: PrId): bool = {
    val pr = prState.get(p)
    all {
      guardExpressVerify(p),
      prState' = prState.set(p, {
        ...pr,
        u0Verified: pr.u0,
        replayedAfterU0Evict: pr.replayedAfterU0Evict or pr.evictedForU0Change,
      }),
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  action expressSubmitReady(p: PrId): bool = {
    val pr = prState.get(p)
    all {
      guardExpressSubmitReady(p),
      prState' = prState.set(p, {
        ...pr,
        labels: Set(L_BUG, L_READY),
        readyOrder: clock,
        checksPassed: false,
      }),
      clock' = clock + 1,
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  action expressConflictFixAndRebase(p: PrId): bool = {
    val pr = prState.get(p)
    val tip = mainTip.get(pr.repo)
    all {
      guardExpressConflictFix(p),
      prState' = prState.set(p, {
        ...pr,
        status: Open,
        baseCommit: tip,
        headCommit: pr.headCommit + 1,
        u0: pr.u0 + 1,
        labels: Set(L_BUG),
        evictCount: 0,
        checksPassed: false,
        hasConflict: false,
      }),
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // =========================================================================
  // Actions: merge-queue (Single-Repo Mutex Dequeue & In-Flight Maintenance)
  // =========================================================================

  // Dequeue when repo has no inFlight PR: strictly prioritizes Tier 0 > Tier 1 > Tier 2
  action dequeueWhenIdle(r: Repo, p: PrId): bool = {
    val pr = prState.get(p)
    val tip = mainTip.get(r)
    val isPrep = L_PREPARING.in(pr.labels)
    val jumped = isTier2Waiting(pr) and tier1Candidates(r) != Set()
    val wasAsyncYielded = p.in(asyncYieldedPrs) and isTier1Waiting(pr)
    nondet rebaseOutcome = Set("same_u0", "changed_u0", "conflict").oneOf()
    all {
      guardDequeueIdle(r, p),
      tier2JumpedTier1' = (tier2JumpedTier1 or jumped),
      if (isPrep) {
        if (pr.baseCommit == tip) {
          all {
            prState' = prState.set(p, {
              ...pr,
              labels: pr.labels.union(Set(L_PROCESSING)),
              wasProcessing: true,
              hasConflict: false,
            }),
            asyncRestored2PL' = asyncRestored2PL,
          }
        } else if (rebaseOutcome == "same_u0") {
          all {
            prState' = prState.set(p, {
              ...pr,
              labels: pr.labels.union(Set(L_PROCESSING)),
              wasProcessing: true,
              baseCommit: tip,
              headCommit: pr.headCommit + 1,
              hasConflict: false,
            }),
            asyncRestored2PL' = (asyncRestored2PL or wasAsyncYielded),
          }
        } else if (rebaseOutcome == "changed_u0") {
          all {
            prState' = prState.set(p, {
              ...pr,
              labels: pr.labels.union(Set(L_PROCESSING)),
              wasProcessing: true,
              baseCommit: tip,
              headCommit: pr.headCommit + 1,
              u0: pr.u0 + 1,
              hasConflict: false,
            }),
            asyncRestored2PL' = (asyncRestored2PL or wasAsyncYielded),
          }
        } else {
          // Conflict during preparing rebase: hold lock for in-place resolution
          all {
            prState' = prState.set(p, {
              ...pr,
              labels: pr.labels.union(Set(L_PROCESSING)),
              wasProcessing: true,
              hasConflict: true,
            }),
            asyncRestored2PL' = asyncRestored2PL,
          }
        }
      } else {
        // Non-preparing (ExpressBug or committed Regular2PL): claim processing
        all {
          prState' = prState.set(p, {
            ...pr,
            labels: pr.labels.union(Set(L_PROCESSING)),
            checksPassed: false,
          }),
          asyncRestored2PL' = asyncRestored2PL,
        }
      },
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      clock' = clock,
      mergeLog' = mergeLog,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
    }
  }

  // Path 1 (requireChecks = false): Synchronous in-place preemption!
  // Never removes processing from preparing holder h; rebases & merges ExpressBug b
  // and atomically rebases h onto new mainTip[r] in the same mutex step.
  // If b conflicts or changes u0, only b is evicted and h is untouched.
  action dequeueSyncPreempt(r: Repo, b: PrId, h: PrId): bool = {
    val bp = prState.get(b)
    val hp = prState.get(h)
    val hAg = agendaState.get(hp.agenda)
    val tip = mainTip.get(r)
    val newTip = tip + 1
    nondet bugRebaseOutcome = Set("same_u0", "changed_u0", "conflict").oneOf()
    nondet holderRebaseOutcome = Set("same_u0", "changed_u0", "conflict").oneOf()
    val bugCanMerge =
      bp.u0 == bp.u0Verified and
      (bp.baseCommit == tip or bugRebaseOutcome == "same_u0")
    all {
      guardDequeueSyncPreempt(r, b, h),
      if (bugCanMerge) {
        val mergedB = {
          ...bp,
          status: Merged,
          baseCommit: tip,
          headCommit: if (bp.baseCommit < tip) bp.headCommit + 1 else bp.headCommit,
          labels: bp.labels.exclude(Set(L_READY, L_PROCESSING)),
        }
        val rebasedH =
          if (holderRebaseOutcome == "same_u0") {
            { ...hp, baseCommit: newTip, headCommit: hp.headCommit + 1, hasConflict: false }
          } else if (holderRebaseOutcome == "changed_u0") {
            { ...hp, baseCommit: newTip, headCommit: hp.headCommit + 1, u0: hp.u0 + 1, hasConflict: false }
          } else {
            { ...hp, hasConflict: true }
          }
        val rec: MergeRecord = {
          pr: b,
          repo: r,
          baseAtMerge: tip,
          mainTipBeforeMerge: tip,
          mainTipAfterMerge: newTip,
          u0AtMerge: bp.u0,
          u0VerifiedAtMerge: bp.u0Verified,
          checksSatisfied: true,
        }
        all {
          mainTip' = mainTip.set(r, newTip),
          prState' = prState.set(b, mergedB).set(h, rebasedH),
          mergeLog' = mergeLog.append(rec),
          syncPreemptedPausedAndRebased' = (
            syncPreemptedPausedAndRebased or
            (hAg.pausedForRes and holderRebaseOutcome != "conflict")
          ),
        }
      } else {
        // Evict ONLY ExpressBug b (conflict or patch_changed); holder h is completely untouched!
        val isU0Change = (bp.u0 != bp.u0Verified) or (bp.baseCommit < tip and bugRebaseOutcome == "changed_u0")
        val evictedB = {
          ...bp,
          status: Evicted,
          labels: bp.labels.exclude(Set(L_READY, L_PROCESSING)).union(Set(L_ACTION_REQUIRED)),
          evictCount: bp.evictCount + 1,
          evictedForU0Change: bp.evictedForU0Change or isU0Change,
        }
        all {
          mainTip' = mainTip,
          prState' = prState.set(b, evictedB),
          mergeLog' = mergeLog,
          syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
        }
      },
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      clock' = clock,
      tier2JumpedTier1' = tier2JumpedTier1,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Path 2 (requireChecks = true): Asynchronous preemption handoff!
  // Holder h temporarily yields processing (retaining preparing + ready, wasProcessing = true -> Tier 1),
  // ExpressBug b acquires processing to run async checks.
  action dequeueAsyncPreempt(r: Repo, b: PrId, h: PrId): bool = {
    val bp = prState.get(b)
    val hp = prState.get(h)
    all {
      guardDequeueAsyncPreempt(r, b, h),
      prState' = prState
        .set(h, {
          ...hp,
          labels: hp.labels.exclude(Set(L_PROCESSING)),
          wasProcessing: true,
        })
        .set(b, {
          ...bp,
          labels: bp.labels.union(Set(L_PROCESSING)),
          checksPassed: false,
        }),
      asyncYieldedPrs' = asyncYieldedPrs.union(Set(h)),
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Rebase a committed in-flight PR (ExpressBug or committed Regular2PL) when behind mainTip[r]
  action committedInFlightSync(r: Repo, p: PrId): bool = {
    val pr = prState.get(p)
    val tip = mainTip.get(r)
    nondet rebaseOutcome = Set("same_u0", "changed_u0", "conflict").oneOf()
    all {
      guardCommittedInFlightSync(r, p),
      if (rebaseOutcome == "same_u0" and pr.u0 == pr.u0Verified) {
        prState' = prState.set(p, {
          ...pr,
          baseCommit: tip,
          headCommit: pr.headCommit + 1,
          checksPassed: false,
        })
      } else {
        // Conflict or u0 changed -> evict without pushing/merging
        val isU0Change = (pr.u0 != pr.u0Verified) or (rebaseOutcome == "changed_u0")
        prState' = prState.set(p, {
          ...pr,
          status: Evicted,
          labels: pr.labels.exclude(Set(L_READY, L_PROCESSING)).union(Set(L_ACTION_REQUIRED)),
          evictCount: pr.evictCount + 1,
          evictedForU0Change: pr.evictedForU0Change or isU0Change,
          checksPassed: false,
        })
      },
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Async CI checks settle for an up-to-date committed in-flight PR when requireChecks = true
  action asyncChecksComplete(p: PrId): bool = {
    val pr = prState.get(p)
    nondet passed = Set(true, false).oneOf()
    all {
      guardAsyncChecksComplete(p),
      if (passed) {
        prState' = prState.set(p, { ...pr, checksPassed: true })
      } else {
        prState' = prState.set(p, {
          ...pr,
          status: Evicted,
          labels: pr.labels.exclude(Set(L_READY, L_PROCESSING)).union(Set(L_ACTION_REQUIRED)),
          evictCount: pr.evictCount + 1,
          checksPassed: false,
        })
      },
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Merge an up-to-date committed in-flight PR (enforcing u0 == u0Verified soundness)
  action committedInFlightMerge(r: Repo, p: PrId): bool = {
    val pr = prState.get(p)
    val tip = mainTip.get(r)
    val newTip = tip + 1
    all {
      guardCommittedInFlightMerge(r, p),
      if (pr.u0 == pr.u0Verified) {
        val rec: MergeRecord = {
          pr: p,
          repo: r,
          baseAtMerge: pr.baseCommit,
          mainTipBeforeMerge: tip,
          mainTipAfterMerge: newTip,
          u0AtMerge: pr.u0,
          u0VerifiedAtMerge: pr.u0Verified,
          checksSatisfied: not(repoRequireChecks.get(r)) or pr.checksPassed,
        }
        all {
          mainTip' = mainTip.set(r, newTip),
          prState' = prState.set(p, {
            ...pr,
            status: Merged,
            labels: pr.labels.exclude(Set(L_READY, L_PROCESSING)),
            wasProcessing: false,
          }),
          mergeLog' = mergeLog.append(rec),
        }
      } else {
        // Defensive u0 guard: never merge unverified u0
        all {
          mainTip' = mainTip,
          prState' = prState.set(p, {
            ...pr,
            status: Evicted,
            labels: pr.labels.exclude(Set(L_READY, L_PROCESSING)).union(Set(L_ACTION_REQUIRED)),
            evictCount: pr.evictCount + 1,
            evictedForU0Change: true,
            checksPassed: false,
          }),
          mergeLog' = mergeLog,
        }
      },
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      clock' = clock,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // In-flight preparing PR rebase maintenance if behind mainTip[r]
  action preparingInFlightRebase(r: Repo, p: PrId): bool = {
    val pr = prState.get(p)
    val tip = mainTip.get(r)
    nondet rebaseOutcome = Set("same_u0", "changed_u0", "conflict").oneOf()
    all {
      pr.repo == r,
      pr.status == Open,
      L_PROCESSING.in(pr.labels),
      L_PREPARING.in(pr.labels),
      pr.baseCommit < tip,
      not(pr.hasConflict),
      if (rebaseOutcome == "same_u0") {
        prState' = prState.set(p, { ...pr, baseCommit: tip, headCommit: pr.headCommit + 1, hasConflict: false })
      } else if (rebaseOutcome == "changed_u0") {
        prState' = prState.set(p, { ...pr, baseCommit: tip, headCommit: pr.headCommit + 1, u0: pr.u0 + 1, hasConflict: false })
      } else {
        prState' = prState.set(p, { ...pr, hasConflict: true })
      },
      mainTip' = mainTip,
      repoRequireChecks' = repoRequireChecks,
      agendaState' = agendaState,
      clock' = clock,
      mergeLog' = mergeLog,
      tier2JumpedTier1' = tier2JumpedTier1,
      syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
      asyncYieldedPrs' = asyncYieldedPrs,
      asyncRestored2PL' = asyncRestored2PL,
    }
  }

  // Stutter step only when all active agendas have finished (ensuring genuine global deadlock check)
  action stutter: bool = all {
    PRS.forall(p => {
      val pr = prState.get(p)
      val ag = agendaState.get(pr.agenda)
      not(ag.active) or pr.status == Merged or pr.evictCount >= MAX_EVICT_ATTEMPTS
    }),
    mainTip' = mainTip,
    repoRequireChecks' = repoRequireChecks,
    prState' = prState,
    agendaState' = agendaState,
    clock' = clock,
    mergeLog' = mergeLog,
    tier2JumpedTier1' = tier2JumpedTier1,
    syncPreemptedPausedAndRebased' = syncPreemptedPausedAndRebased,
    asyncYieldedPrs' = asyncYieldedPrs,
    asyncRestored2PL' = asyncRestored2PL,
  }

  // =========================================================================
  // Next-State Relation
  // =========================================================================

  action step = any {
    nondet a = AGENDAS.oneOf()
    nondet p = PRS.oneOf()
    regularApplyLock(a, p),

    nondet a = AGENDAS.oneOf()
    regularAcquireRes(a),

    nondet a = AGENDAS.oneOf()
    regularPauseForRes(a),

    nondet a = AGENDAS.oneOf()
    regularResumeFromPause(a),

    nondet a = AGENDAS.oneOf()
    regularVerifyAndReleaseRes(a),

    nondet a = AGENDAS.oneOf()
    nondet p = PRS.oneOf()
    regularInPlaceConflictFix(a, p),

    regularDiscoverCrossRepoBug,

    nondet a = AGENDAS.oneOf()
    regularClearExternalWait(a),

    nondet a = AGENDAS.oneOf()
    regularCommitPreparing(a),

    nondet p = PRS.oneOf()
    regularEvictedConflictFix(p),

    nondet p = PRS.oneOf()
    regularEvictedReplayAndRequeue(p),

    nondet p = PRS.oneOf()
    expressVerifyEvidence(p),

    nondet p = PRS.oneOf()
    expressSubmitReady(p),

    nondet p = PRS.oneOf()
    expressConflictFixAndRebase(p),

    nondet r = REPOS.oneOf()
    nondet p = PRS.oneOf()
    dequeueWhenIdle(r, p),

    nondet r = REPOS.oneOf()
    nondet b = PRS.oneOf()
    nondet h = PRS.oneOf()
    dequeueSyncPreempt(r, b, h),

    nondet r = REPOS.oneOf()
    nondet b = PRS.oneOf()
    nondet h = PRS.oneOf()
    dequeueAsyncPreempt(r, b, h),

    nondet r = REPOS.oneOf()
    nondet p = PRS.oneOf()
    committedInFlightSync(r, p),

    nondet p = PRS.oneOf()
    asyncChecksComplete(p),

    nondet r = REPOS.oneOf()
    nondet p = PRS.oneOf()
    committedInFlightMerge(r, p),

    nondet r = REPOS.oneOf()
    nondet p = PRS.oneOf()
    preparingInFlightRebase(r, p),

    stutter,
  }

  // =========================================================================
  // 4 Safety Invariants
  // =========================================================================

  // 1. At most one Open PR per repo carries `processing` at any time;
  //    no Merged or Evicted PR ever carries `processing`.
  val inv_AtMostOneProcessingPerRepo: bool =
    REPOS.forall(r => {
      val processingOpen = PRS.filter(p => {
        val pr = prState.get(p)
        pr.repo == r and pr.status == Open and L_PROCESSING.in(pr.labels)
      })
      val processingNonOpen = PRS.filter(p => {
        val pr = prState.get(p)
        pr.repo == r and pr.status != Open and L_PROCESSING.in(pr.labels)
      })
      processingOpen.size() <= 1 and processingNonOpen.size() == 0
    })

  // 2. Every PR merged to main is strictly linearizable onto mainTip[r] at merge time,
  //    satisfies u0 == u0Verified and required checks, and merges at most once.
  val inv_MainLinearizableAndU0Sound: bool = {
    val logValid = mergeLog.foldl(true, (acc, m) =>
      acc and
      m.baseAtMerge == m.mainTipBeforeMerge and
      m.mainTipAfterMerge == m.mainTipBeforeMerge + 1 and
      m.u0AtMerge == m.u0VerifiedAtMerge and
      m.checksSatisfied
    )
    val perRepoLinearizable = REPOS.forall(r => {
      val finalTip = mergeLog.foldl(0, (expectedTip, m) =>
        if (m.repo != r) expectedTip
        else if (m.mainTipBeforeMerge == expectedTip and m.mainTipAfterMerge == expectedTip + 1) expectedTip + 1
        else -1
      )
      finalTip == mainTip.get(r)
    })
    val mergedPrsSound = PRS.forall(p => {
      val pr = prState.get(p)
      val countInLog = mergeLog.foldl(0, (c, m) => if (m.pr == p) c + 1 else c)
      if (pr.status == Merged) countInLog == 1 and pr.u0 == pr.u0Verified
      else countInLog == 0
    })
    logValid and perRepoLinearizable and mergedPrsSound
  }

  // 3. Once a Tier-1 PR (wasProcessing && preparing && ready, waiting after async preemption)
  //    exists in repo r, no Tier-2 regular PR can acquire `processing` ahead of it.
  //    (Only a Tier-0 ExpressBug may hold `processing` while a Tier-1 PR waits.)
  val inv_Preempted2PLNeverOrphaned: bool =
    not(tier2JumpedTier1) and
    REPOS.forall(r => {
      val hasTier1 = PRS.exists(p => prState.get(p).repo == r and isTier1Waiting(prState.get(p)))
      hasTier1 implies PRS.forall(p => {
        val pr = prState.get(p)
        (pr.repo == r and L_PROCESSING.in(pr.labels)) implies (pr.kind == ExpressBug and isTier0(pr))
      })
    })

  // 4. Whenever an active, unmerged, recoverable ExpressBug PR exists, at least one
  //    enabled legal protocol action can directly advance it (or finish the committed
  //    in-flight PR currently occupying its repo slot), even when all Regular2PL
  //    transactions are holding locks in paused_for_resource or cross-repo 2PL wait.
  def canAdvanceBug(b: PrId): bool = {
    val pr = prState.get(b)
    val r = pr.repo
    guardExpressConflictFix(b) or
    guardExpressVerify(b) or
    guardExpressSubmitReady(b) or
    // Direct progress when b itself holds processing
    guardCommittedInFlightSync(r, b) or
    guardAsyncChecksComplete(b) or
    guardCommittedInFlightMerge(r, b) or
    // Queue progress when b is queued as Tier-0
    (isTier0(pr) and not(L_PROCESSING.in(pr.labels)) and (
      // Repo idle -> dequeue b (or another earlier Tier-0 ExpressBug)
      PRS.exists(t0 => guardDequeueIdle(r, t0) and prState.get(t0).kind == ExpressBug) or
      // Repo held by uncommitted preparing PR -> sync or async preemption
      PRS.exists(h =>
        PRS.exists(t0 =>
          guardDequeueSyncPreempt(r, t0, h) or guardDequeueAsyncPreempt(r, t0, h)
        )
      ) or
      // Repo held by committed (non-preparing) PR -> that committed PR can advance & finish
      PRS.exists(h =>
        guardCommittedInFlightSync(r, h) or
        guardAsyncChecksComplete(h) or
        guardCommittedInFlightMerge(r, h)
      )
    ))
  }

  val inv_NoBugDeadlock: bool =
    PRS.forall(b => {
      val pr = prState.get(b)
      val ag = agendaState.get(pr.agenda)
      (pr.kind == ExpressBug and ag.active and pr.status != Merged and pr.evictCount < MAX_EVICT_ATTEMPTS)
        implies canAdvanceBug(b)
    })

  // =========================================================================
  // 3 Reachability Witnesses (Verified via --invariant='not(witness_...)')
  // =========================================================================

  // Witness 1: Sync ExpressBug (requireChecks = false) preempts a paused_for_resource
  // preparing holder in-place, merges to mainTip, and atomically rebases the holder.
  val witness_SyncExpressPreemptsPausedPreparingAndRebasesHolder: bool =
    syncPreemptedPausedAndRebased

  // Witness 2: Async ExpressBug (requireChecks = true) causes preparing 2PL holder to
  // yield processing to Tier-1, merges after checks, and Tier-1 holder is restored & rebased.
  val witness_AsyncExpressYieldsAndRestores2PL: bool =
    asyncRestored2PL

  // Witness 3: A PR encounters u0 change on rebase, gets evicted (not merged),
  // rebases + replays evidence (updating u0Verified), and subsequently merges cleanly.
  val witness_U0ChangedEvictsAndReplaysBeforeMerge: bool =
    PRS.exists(p => {
      val pr = prState.get(p)
      pr.status == Merged and pr.evictedForU0Change and pr.replayedAfterU0Evict
    })

}
