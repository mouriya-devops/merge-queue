// Admission by conflict: independent PRs verify and land together, a conflicting PR waits for the earlier one,
// and every conflicting PR waits for a bug PR until it has landed and the issues it affects are corrected.
//
//   quint run spec/admission.qnt --main admission --max-samples 1000 --max-steps 30 \
//     --invariants landsOnlyValidEvidence laterNeverVoidsEarlier provesOnlyCorrectedText neverStuck
//   quint run spec/admission.qnt --main admission --invariant notAllLanded      (violated: completion is reachable)
//   quint run spec/admission.qnt --main bug_waits --invariant neverStuck        (violated: why a bug PR must not depend on a queued PR)
module queue {
  const BUG_MAY_WAIT: bool

  type Pair = (int, int)

  pure val PRS = Set(1, 2, 3)
  pure val BUGS = Set(1)
  pure val REPOS_OF = Map(1 -> Set(1), 2 -> Set(1, 2), 3 -> Set(1, 2))
  pure val PRESENT = 0
  pure val LAPSED = -1
  pure val pairs: Set[Pair] = tuples(PRS, PRS).filter(p => p._1 < p._2)
  pure val places: Set[Pair] = tuples(PRS, Set(1, 2)).filter(p => p._2.in(REPOS_OF.get(p._1)))

  var need: int -> int
  var conflicts: Set[Pair]
  var number: Pair -> int
  var nextNumber: int
  var progress: int -> int
  var provenOver: int -> Set[int]
  var landed: Set[int]
  var correcting: Set[int]
  var away: int -> int
  var hasLeft: Set[int]
  var hasRepatched: Set[int]
  var laterVoided: bool
  var staleLanded: bool

  def clash(a: int, b: int): bool = (a, b).in(conflicts) or (b, a).in(conflicts)
  def entered(t: int): bool = REPOS_OF.get(t).forall(r => number.get((t, r)) > 0)
  def isLive(t: int): bool = entered(t) and not(t.in(landed)) and away.get(t) == PRESENT
  def isAhead(e: int, t: int): bool = REPOS_OF.get(e).intersect(REPOS_OF.get(t)).exists(r => and {
    number.get((e, r)) > 0,
    or { number.get((t, r)) == 0, number.get((e, r)) < number.get((t, r)) },
  })

  def waitsFor(t: int): Set[int] = PRS.filter(e => and {
    e != t,
    or { not(e.in(landed)), e.in(correcting) },
    clash(e, t),
    or {
      e.in(correcting),
      and { e.in(BUGS), entered(e), or { not(t.in(BUGS)), isAhead(e, t) } },
      and { not(e.in(BUGS)), not(t.in(BUGS)), away.get(e) == PRESENT, isAhead(e, t) },
    },
  })

  def canProve(t: int): bool = isLive(t) and progress.get(t) < need.get(t) and waitsFor(t) == Set()
  def canLand(t: int): bool = isLive(t) and progress.get(t) == need.get(t) and waitsFor(t) == Set()
  def canEnter(t: int, r: int): bool = not(t.in(landed)) and away.get(t) == PRESENT and number.get((t, r)) == 0
  def canReturn(t: int): bool = away.get(t) == LAPSED or away.get(t).in(landed)
  def dependsOn(t: int): Set[int] = PRS.fold(Set(t), (seen, _) => seen.union(seen.map(s => away.get(s)).filter(p => p > 0)))

  action init = {
    nondet chosen = pairs.powerset().oneOf()
    nondet sizes = PRS.setOfMaps(Set(1, 2)).oneOf()
    all {
      need' = sizes, conflicts' = chosen, number' = places.mapBy(_ => 0), nextNumber' = 1, progress' = PRS.mapBy(_ => 0),
      provenOver' = PRS.mapBy(_ => Set()), landed' = Set(), away' = PRS.mapBy(_ => PRESENT), hasLeft' = Set(),
      hasRepatched' = Set(), laterVoided' = false, staleLanded' = false, correcting' = Set(),
    }
  }

  // The number is given once and then copied into every repository the PR's tree touches.
  action enter(t: int, r: int): bool = {
    val given = REPOS_OF.get(t).map(o => number.get((t, o))).filter(n => n > 0)
    all {
      canEnter(t, r),
      number' = number.set((t, r), given.fold(nextNumber, (_, n) => n)),
      nextNumber' = nextNumber + 1, correcting' = correcting,
      need' = need, conflicts' = conflicts, progress' = progress, provenOver' = provenOver, landed' = landed, away' = away,
      hasLeft' = hasLeft, hasRepatched' = hasRepatched, laterVoided' = laterVoided, staleLanded' = staleLanded,
    }
  }

  action prove: bool = all {
    PRS.exists(t => canProve(t)),
    progress' = PRS.mapBy(t => if (canProve(t)) progress.get(t) + 1 else progress.get(t)),
    provenOver' = PRS.mapBy(t => if (canProve(t) and progress.get(t) == 0) landed else provenOver.get(t)),
    correcting' = correcting,
    need' = need, conflicts' = conflicts, number' = number, nextNumber' = nextNumber, landed' = landed, away' = away,
    hasLeft' = hasLeft, hasRepatched' = hasRepatched, laterVoided' = laterVoided, staleLanded' = staleLanded,
  }

  action land(t: int): bool = {
    val hit = PRS.filter(u => and { u != t, not(u.in(landed)), clash(t, u), progress.get(u) > 0 })
    all {
      canLand(t),
      landed' = landed.union(Set(t)),
      correcting' = correcting.union(Set(t).intersect(BUGS)),
      progress' = PRS.mapBy(u => if (u.in(hit)) 0 else progress.get(u)),
      laterVoided' = (laterVoided or hit.exists(u => not(t.in(BUGS)) and not(u.in(BUGS)) and away.get(u) == PRESENT and isAhead(u, t))),
      staleLanded' = (staleLanded or landed.exists(l => clash(l, t) and not(l.in(provenOver.get(t))))),
      need' = need, conflicts' = conflicts, number' = number, nextNumber' = nextNumber, provenOver' = provenOver, away' = away,
      hasLeft' = hasLeft, hasRepatched' = hasRepatched,
    }
  }

  action corrected(t: int): bool = all {
    t.in(correcting),
    correcting' = correcting.exclude(Set(t)),
    need' = need, conflicts' = conflicts, number' = number, nextNumber' = nextNumber, progress' = progress,
    provenOver' = provenOver, landed' = landed, away' = away, hasLeft' = hasLeft, hasRepatched' = hasRepatched,
    laterVoided' = laterVoided, staleLanded' = staleLanded,
  }

  action leave(t: int, cause: int): bool = all {
    isLive(t),
    not(t.in(hasLeft)),
    or { BUG_MAY_WAIT, not(t.in(BUGS)), cause == LAPSED },
    or { cause == LAPSED, and { cause != t, not(cause.in(landed)), not(t.in(dependsOn(cause))) } },
    away' = away.set(t, cause),
    hasLeft' = hasLeft.union(Set(t)), correcting' = correcting,
    progress' = progress.set(t, 0),
    need' = need, conflicts' = conflicts, number' = number, nextNumber' = nextNumber, provenOver' = provenOver,
    landed' = landed, hasRepatched' = hasRepatched, laterVoided' = laterVoided, staleLanded' = staleLanded,
  }

  action comeBack(t: int): bool = all {
    away.get(t) != PRESENT,
    canReturn(t),
    away' = away.set(t, PRESENT), correcting' = correcting,
    need' = need, conflicts' = conflicts, number' = number, nextNumber' = nextNumber, progress' = progress,
    provenOver' = provenOver, landed' = landed, hasLeft' = hasLeft, hasRepatched' = hasRepatched,
    laterVoided' = laterVoided, staleLanded' = staleLanded,
  }

  action push(t: int): bool = {
    val mine = pairs.filter(p => p._1 == t or p._2 == t)
    nondet fresh = mine.powerset().oneOf()
    all {
      isLive(t),
      not(t.in(hasRepatched)),
      hasRepatched' = hasRepatched.union(Set(t)), correcting' = correcting,
      conflicts' = conflicts.exclude(mine).union(fresh),
      progress' = progress.set(t, 0),
      need' = need, number' = number, nextNumber' = nextNumber, provenOver' = provenOver, landed' = landed, away' = away,
      hasLeft' = hasLeft, laterVoided' = laterVoided, staleLanded' = staleLanded,
    }
  }

  action done: bool = all {
    landed == PRS,
    correcting == Set(),
    correcting' = correcting,
    need' = need, conflicts' = conflicts, number' = number, nextNumber' = nextNumber, progress' = progress,
    provenOver' = provenOver, landed' = landed, away' = away, hasLeft' = hasLeft, hasRepatched' = hasRepatched,
    laterVoided' = laterVoided, staleLanded' = staleLanded,
  }

  action step = any {
    { nondet p = places.oneOf() enter(p._1, p._2) },
    prove,
    { nondet t = PRS.oneOf() land(t) },
    { nondet t = BUGS.oneOf() corrected(t) },
    { nondet t = PRS.oneOf() nondet cause = PRS.union(Set(LAPSED)).oneOf() leave(t, cause) },
    { nondet t = PRS.oneOf() comeBack(t) },
    { nondet t = PRS.oneOf() push(t) },
    done,
  }

  val landsOnlyValidEvidence = not(staleLanded)
  val laterNeverVoidsEarlier = not(laterVoided)
  val provesOnlyCorrectedText = correcting.forall(b => PRS.forall(t => clash(b, t) and not(t.in(landed)) implies progress.get(t) == 0))
  val neverStuck = or {
    landed == PRS,
    correcting != Set(),
    places.exists(p => canEnter(p._1, p._2)),
    PRS.exists(t => canProve(t) or canLand(t) or (away.get(t) != PRESENT and canReturn(t))),
  }
  val notAllLanded = landed != PRS
}

module admission {
  import queue(BUG_MAY_WAIT = false).*
}

module bug_waits {
  import queue(BUG_MAY_WAIT = true).*
}
