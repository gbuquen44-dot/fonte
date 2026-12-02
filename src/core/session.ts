import type { EquipKind, LiftKey, LoggedSet, PlannedExercise, PlannedSession, PlannedSet, PostCheck, Scheme, SessionLog } from './types';
import { EXERCISES } from '../data/exercises';
import { currentE1rm, detectPRs, floorLoad, roundLoad } from './lifting';
import { exactRpe, pctForRepsToFailure } from './program';
import type { ISODate } from './dates';
import { normalizeGroups } from './edit';

export interface Step {
  ex: number;
  set: number;
}

export function createSession(p: PlannedSession, date: ISODate, id: string, now: number): SessionLog {
  return {
    id,
    date,
    block: p.block,
    week: p.week,
    key: p.key,
    title: p.title,
    startedAt: now,
    status: 'active',
    plan: structuredClone(p.exercises),
    sets: [],
    skipped: [],
    adjust: {},
    prs: [],
    updatedAt: now,
  };
}

/** Set order, with superset groups alternating set by set. */
export function flowSteps(plan: PlannedExercise[]): Step[] {
  const steps: Step[] = [];
  let i = 0;
  while (i < plan.length) {
    const group = plan[i].group;
    if (!group) {
      plan[i].sets.forEach((_, s) => steps.push({ ex: i, set: s }));
      i++;
      continue;
    }
    const members: number[] = [];
    while (i < plan.length && plan[i].group === group) members.push(i++);
    const rounds = Math.max(...members.map((m) => plan[m].sets.length));
    for (let r = 0; r < rounds; r++) {
      for (const m of members) if (r < plan[m].sets.length) steps.push({ ex: m, set: r });
    }
  }
  return steps;
}

const plannedAt = (s: SessionLog, st: Step): PlannedSet => s.plan[st.ex].sets[st.set];

export const isDone = (s: SessionLog, plannedId: string) => s.sets.some((x) => x.plannedId === plannedId);

export function currentStep(s: SessionLog): Step | null {
  for (const st of flowSteps(s.plan)) {
    const id = plannedAt(s, st).id;
    if (!isDone(s, id) && !s.skipped.includes(id)) return st;
  }
  return null;
}

export function peekNext(s: SessionLog, st: Step): Step | null {
  const steps = flowSteps(s.plan);
  const from = steps.findIndex((x) => x.ex === st.ex && x.set === st.set);
  for (let i = from + 1; i < steps.length; i++) {
    const id = plannedAt(s, steps[i]).id;
    if (!isDone(s, id) && !s.skipped.includes(id)) return steps[i];
  }
  return null;
}

export function progress(s: SessionLog): { done: number; total: number } {
  const all = s.plan.flatMap((e) => e.sets).filter((x) => !s.skipped.includes(x.id));
  return { done: all.filter((x) => isDone(s, x.id)).length, total: all.length };
}

export interface Prefill {
  load: number;
  reps: number;
  pct?: number;
  /** A short sentence about what the app decided for this set. */
  hint?: string;
  first?: boolean;
  /** Set when he last logged this exercise side by side. */
  left?: number;
  right?: number;
  repsLeft?: number;
  repsRight?: number;
}

/** Carries the left and right loads of the set a prefill comes from, moved by the same step. */
function withSides(p: Prefill, from?: LoggedSet): Prefill {
  if (from?.left === undefined || from.right === undefined) return p;
  const d = p.load - from.load;
  return { ...p, left: +(from.left + d).toFixed(2), right: +(from.right + d).toFixed(2) };
}

/** The sets of the last session that had this exercise, in order, and when it was. */
export function lastTime(exId: string, history: SessionLog[]): { sets: LoggedSet[]; date?: string } {
  const accOnly = !!liftOf(exId);
  const sorted = [...history].sort((a, b) => b.startedAt - a.startedAt);
  for (const h of sorted) {
    const sets = h.sets.filter((x) => x.exId === exId && x.type !== 'ramp' && (!accOnly || x.type === 'acc' || x.type === 'top' || x.type === 'work'));
    if (sets.length) return { sets, date: h.date };
  }
  return { sets: [] };
}

/** Today's aim for set i of an accessory, from the same set last time: one more rep, or more load once the top of the range is reached or reps were left in the tank. */
export function targetFor(last: LoggedSet[], i: number, ps: PlannedSet, step: number): Prefill {
  const ok = last.filter((x) => !x.failed);
  const top = ps.max ? Infinity : ps.repsMax ?? ps.reps;
  const allTop = ok.length >= 2 && ok.every((x) => x.reps >= top);
  if (allTop && top > ps.reps) {
    return withSides({ load: ok[0].load + step, reps: ps.reps, hint: `${top} reps partout la dernière fois : +${kgText(step)} kg.` }, ok[0]);
  }
  const same = ok[Math.min(i, ok.length - 1)];
  if (!same) return { load: 0, reps: ps.reps };
  const easy = same.rpe !== undefined && same.rpe <= 7 && !ps.max && same.reps >= ps.reps;
  if (easy) {
    const left = Math.round(10 - (same.rpe as number));
    const t = withSides({ load: same.load + step, reps: Math.min(same.reps, top), hint: `Il t'en restait ${left >= 5 ? '5 ou plus' : left} la dernière fois : +${kgText(step)} kg.` }, same);
    return same.repsLeft !== undefined && same.repsRight !== undefined ? { ...t, repsLeft: Math.min(same.repsLeft, top), repsRight: Math.min(same.repsRight, top) } : t;
  }
  const goal = Math.min(same.reps + 1, top);
  const was = same.left !== undefined && same.right !== undefined ? `gauche ${kgText(same.left)}, droite ${kgText(same.right)} kg` : `${kgText(same.load)} kg`;
  const t = withSides({ load: same.load, reps: goal, hint: goal > same.reps ? `La dernière fois : ${same.reps} reps. Vise ${goal}.` : `La dernière fois : ${was} × ${same.reps}.` }, same);
  return same.repsLeft !== undefined && same.repsRight !== undefined ? { ...t, repsLeft: Math.min(same.repsLeft + 1, top), repsRight: Math.min(same.repsRight + 1, top) } : t;
}

const START_LOAD: Record<EquipKind, number> = { barbell: 40, smith: 40, machine: 30, cable: 20, dumbbell: 12, bodyweight: 0 };

/** A squat or a bench done as an accessory only looks back at accessory sets: his old heavy singles would pick a load he cannot do for 6 reps. */
function lastSetsOf(exId: string, history: SessionLog[], accOnly = false): LoggedSet[] {
  const sorted = [...history].sort((a, b) => b.startedAt - a.startedAt);
  for (const h of sorted) {
    const sets = h.sets.filter((x) => x.exId === exId && !x.failed && x.type !== 'ramp' && (!accOnly || x.type === 'acc'));
    if (sets.length) return sets;
  }
  return [];
}

export const liftOf = (exId: string): LiftKey | undefined => EXERCISES[exId]?.lift ?? EXERCISES[exId]?.tm;

export function lastBest(exId: string, history: SessionLog[], accOnly = false): LoggedSet | undefined {
  const sets = lastSetsOf(exId, history, accOnly);
  return sets.length ? sets.reduce((a, b) => (b.load * (1 + b.reps / 30) > a.load * (1 + a.reps / 30) ? b : a)) : undefined;
}

const kgText = (n: number) => String(n).replace('.', ',');

export function prefill(s: SessionLog, st: Step, tm: Record<LiftKey, number>, history: SessionLog[]): Prefill {
  const ex = s.plan[st.ex];
  const ps = ex.sets[st.set];
  const def = EXERCISES[ex.exId];
  const adjust = s.adjust[ex.exId] ?? 1;

  if (ps.pct !== undefined) {
    const lift = def?.lift ?? def?.tm;
    const twin = s.sets
      .filter((x) => {
        if (x.exId !== ex.exId) return false;
        const p = ex.sets.find((q) => q.id === x.plannedId);
        return p?.pct === ps.pct && p?.reps === ps.reps && p?.type === ps.type;
      })
      .pop();
    if (twin) return { load: twin.load, reps: ps.reps, pct: ps.pct };
    const base = lift ? tm[lift] : 0;
    const raw = (base * ps.pct) / 100;
    const load = roundLoad(ps.type === 'ramp' ? raw : raw * adjust, 2.5);
    return { load, reps: ps.reps, pct: ps.pct };
  }

  if (ps.type === 'top' || ps.type === 'work') return strengthPrefill(s.sets, ex.exId, ps, tm, history);

  const here = s.sets.filter((x) => x.exId === ex.exId);
  const lift = liftOf(ex.exId);
  const last = lastSetsOf(ex.exId, history, !!lift);
  const top = ps.max ? Infinity : ps.repsMax ?? ps.reps;
  const stepKg = def?.step ?? 2.5;
  if (here.length) {
    const prev = here[here.length - 1];
    const aim = last.length ? targetFor(last, st.set, ps, stepKg) : null;
    if (aim && aim.load === prev.load) return withSides({ ...aim, hint: undefined }, prev);
    const t = withSides({ load: prev.load, reps: Math.min(prev.reps || ps.reps, top) }, prev);
    return prev.repsLeft !== undefined && prev.repsRight !== undefined ? { ...t, repsLeft: prev.repsLeft, repsRight: prev.repsRight } : t;
  }
  if (!last.length && lift && tm[lift]) {
    const pct = pctForRepsToFailure(ps.reps + 10 - (ps.rpe ?? 9));
    return { load: roundLoad((tm[lift] * pct) / 100, 2.5), reps: ps.reps, first: true, hint: 'Charge estimée sur ton max : ajuste dès la première série.' };
  }
  if (!last.length) {
    const kind = def?.kind ?? 'machine';
    return {
      load: START_LOAD[kind],
      reps: ps.reps,
      first: true,
      hint: kind === 'bodyweight' ? 'Première fois : 0 kg de lest si tu n\'en mets pas.' : 'Première fois : mets ta charge habituelle, l\'appli la retient.',
    };
  }

  return targetFor(last, st.set, ps, stepKg);
}

/** The back-off sets of the strength format, as a share of the heavy set. */
export const BACKOFF = 0.9;

/** Load for reps at an RPE, from an estimated max (Brzycki on reps + reps in reserve). */
const loadFor = (max: number, reps: number, rpe: number) => roundLoad((max * (37 - (reps + 10 - rpe))) / 36, 2.5);

/** Sets of one type in the last muscle-building session that had them. */
function lastOfType(exId: string, type: 'top' | 'work', history: SessionLog[]): LoggedSet[] {
  for (const h of [...history].sort((a, b) => b.startedAt - a.startedAt)) {
    if (h.block !== 0) continue;
    const sets = h.sets.filter((x) => x.exId === exId && x.type === type && !x.failed);
    if (sets.length) return sets;
  }
  return [];
}

/** Strength format: a heavy set that moves up when it was easy, then sets at 90 % of it. */
function strengthPrefill(logged: LoggedSet[], exId: string, ps: PlannedSet, tm: Record<LiftKey, number>, history: SessionLog[]): Prefill {
  const today = logged.filter((x) => x.exId === exId && !x.failed);
  const step = EXERCISES[exId]?.step ?? 2.5;
  const lift = liftOf(exId);
  const max = lift ? currentE1rm(history, lift, tm[lift]) : 0;
  const rpe = ps.rpe ?? 8;

  if (ps.type === 'top') {
    const again = today.filter((x) => x.type === 'top').pop();
    if (again) return { load: again.load, reps: ps.reps };
    const [last] = lastOfType(exId, 'top', history);
    if (last) {
      const easy = last.reps >= ps.reps && last.rpe !== undefined && last.rpe <= rpe;
      const was = `${kgText(last.load)} kg × ${last.reps}${last.rpe !== undefined ? ` à RPE ${kgText(last.rpe)}` : ''}`;
      return easy
        ? { load: last.load + step, reps: ps.reps, hint: `La dernière fois : ${was}. +${kgText(step)} kg.` }
        : { load: last.load, reps: ps.reps, hint: `La dernière fois : ${was}. Même charge.` };
    }
    if (max) return { load: loadFor(max, ps.reps, rpe), reps: ps.reps, first: true, hint: 'Charge estimée sur tes dernières séances : ajuste à l\'échauffement.' };
    return { load: 0, reps: ps.reps, first: true, hint: 'Première fois : mets ta charge, l\'appli la retient.' };
  }

  const prev = today.filter((x) => x.type === 'work').pop();
  if (prev) return { load: prev.load, reps: ps.reps };
  const top = today.filter((x) => x.type === 'top').pop();
  if (top) {
    return { load: roundLoad(top.load * BACKOFF, 2.5), reps: ps.reps, hint: `${Math.round(BACKOFF * 100)} % de ta série lourde (${kgText(top.load)} kg).` };
  }
  const [last] = lastOfType(exId, 'work', history);
  if (last) return { load: last.load, reps: ps.reps, hint: `La dernière fois : ${kgText(last.load)} kg × ${last.reps}.` };
  return { load: max ? loadFor(max, ps.reps, rpe) : 0, reps: ps.reps, first: true };
}

/** Loads the programme shows for the strength format before the session starts. */
export function strengthLoads(e: PlannedExercise, tm: Record<LiftKey, number>, history: SessionLog[]): { top?: number; work?: number } {
  const top = e.sets.find((x) => x.type === 'top');
  const work = e.sets.find((x) => x.type === 'work');
  const t = top ? strengthPrefill([], e.exId, top, tm, history).load : undefined;
  const last = lastOfType(e.exId, 'work', history)[0];
  const w = last ? last.load : t ? roundLoad(t * BACKOFF, 2.5) : work ? strengthPrefill([], e.exId, work, tm, history).load : undefined;
  return { top: t || undefined, work: w || undefined };
}

/** Heavy sets where the reps left in the tank are worth noting. */
export const needsEffort = (p: PlannedSet, lift: boolean) => !!p.ref || p.type === 'top' || p.type === 'test' || (lift && p.type === 'work');

export function logSet(
  s: SessionLog,
  st: Step,
  entry: { load: number; reps: number; rpe?: number; failed?: boolean; left?: number; right?: number; repsLeft?: number; repsRight?: number },
  now: number,
): SessionLog {
  const ex = s.plan[st.ex];
  const ps = ex.sets[st.set];
  const sides = entry.left !== undefined && entry.right !== undefined;
  const sideReps = entry.repsLeft !== undefined && entry.repsRight !== undefined;
  const reps = sideReps ? Math.min(entry.repsLeft as number, entry.repsRight as number) : entry.reps;
  const row: LoggedSet = {
    plannedId: ps.id,
    exId: ex.exId,
    type: ps.type,
    load: sides ? Math.min(entry.left as number, entry.right as number) : entry.load,
    ...(sides ? { left: entry.left, right: entry.right } : {}),
    reps,
    ...(sideReps ? { repsLeft: entry.repsLeft, repsRight: entry.repsRight } : {}),
    rpe: entry.rpe,
    failed: entry.failed || reps === 0,
    at: now,
  };
  const sets = s.sets.filter((x) => x.plannedId !== ps.id).concat(row);
  return { ...s, sets, updatedAt: now };
}

export function undoLast(s: SessionLog, now: number): SessionLog {
  if (!s.sets.length) return s;
  return { ...s, sets: s.sets.slice(0, -1), restUntil: undefined, restTotal: undefined, updatedAt: now };
}

export function skipExercise(s: SessionLog, exIndex: number, now: number): SessionLog {
  const ids = s.plan[exIndex].sets.map((x) => x.id).filter((id) => !isDone(s, id));
  return { ...s, skipped: [...new Set([...s.skipped, ...ids])], restUntil: undefined, restTotal: undefined, updatedAt: now };
}

export function addSet(s: SessionLog, exIndex: number, now: number): SessionLog {
  const plan = structuredClone(s.plan);
  const ex = plan[exIndex];
  const model = ex.sets[ex.sets.length - 1];
  const n = ex.sets.filter((x) => x.id.includes('-x')).length + 1;
  ex.sets.push({ ...model, id: `${model.id.split('-x')[0]}-x${n}`, type: model.type === 'ramp' ? 'work' : model.type, ref: false });
  return { ...s, plan, updatedAt: now };
}

/** Rebuilds an exercise to one of its schemes, as long as none of its sets is done. */
export function pickScheme(s: SessionLog, exIndex: number, scheme: Scheme, now: number): SessionLog {
  const ex = s.plan[exIndex];
  if (!ex.schemes || ex.sets.some((x) => isDone(s, x.id) || s.skipped.includes(x.id))) return s;
  const plan = structuredClone(s.plan);
  const model = ex.sets[0];
  plan[exIndex].sets = Array.from({ length: scheme.sets }, (_, i) => ({ ...model, id: `${ex.exId}-${scheme.sets}x${scheme.reps}-${i}`, reps: scheme.reps, repsMax: scheme.reps }));
  return { ...s, plan, updatedAt: now };
}

export function replaceExercise(s: SessionLog, exIndex: number, newExId: string, now: number): SessionLog {
  const plan = structuredClone(s.plan);
  const ex = plan[exIndex];
  const pending = ex.sets.filter((x) => !isDone(s, x.id) && !s.skipped.includes(x.id));
  if (!pending.length) return s;
  if (pending.length === ex.sets.length) {
    ex.exId = newExId;
    ex.sets = ex.sets.map((x) => ({ ...x, pct: undefined, type: 'acc', reps: x.repsMax ?? Math.max(x.reps, 8), repsMax: x.repsMax ?? 12 }));
    ex.note = undefined;
  } else {
    ex.sets = ex.sets.filter((x) => !pending.includes(x));
    plan.splice(exIndex + 1, 0, {
      exId: newExId,
      group: undefined,
      sets: pending.map((x) => ({ ...x, id: `r-${x.id}`, pct: undefined, type: 'acc' as const, repsMax: x.repsMax ?? 12 })),
    });
  }
  return { ...s, plan, updatedAt: now };
}

/** First and last index of the superset exercise i belongs to (itself alone outside a superset). */
export function blockOf(plan: PlannedExercise[], i: number): [number, number] {
  const g = plan[i]?.group;
  let a = i;
  let b = i;
  if (g) {
    while (a > 0 && plan[a - 1].group === g) a--;
    while (b < plan.length - 1 && plan[b + 1].group === g) b++;
  }
  return [a, b];
}

export const isFinished = (s: SessionLog, i: number) => s.plan[i].sets.every((x) => isDone(s, x.id) || s.skipped.includes(x.id));

/** Exercises still to do, outside the superset he is on. */
export function pendingExercises(s: SessionLog, current: number | null): number[] {
  const [a, b] = current === null ? [-1, -1] : blockOf(s.plan, current);
  return s.plan.map((_, i) => i).filter((i) => (i < a || i > b) && !isFinished(s, i));
}

/** Moves exercise i, with its whole superset, in front of index `to` of the current order. */
function moveBlock(plan: PlannedExercise[], i: number, to: number): PlannedExercise[] {
  const [a, b] = blockOf(plan, i);
  if (to >= a && to <= b + 1) return plan;
  const out = [...plan];
  const block = out.splice(a, b - a + 1);
  out.splice(to > b ? to - block.length : to, 0, ...block);
  return out;
}

/** A machine is free: exercise i runs now, and the one he was on comes right after. */
export function doNow(s: SessionLog, i: number, now: number): SessionLog {
  const cur = currentStep(s);
  if (!cur) return s;
  const plan = moveBlock(s.plan, i, blockOf(s.plan, cur.ex)[0]);
  return plan === s.plan ? s : { ...s, plan, restUntil: undefined, restTotal: undefined, updatedAt: now };
}

/** A machine is taken: exercise i, with its superset, goes to the end. */
export function doLater(s: SessionLog, i: number, now: number): SessionLog {
  const plan = moveBlock(s.plan, i, s.plan.length);
  return plan === s.plan ? s : { ...s, plan, updatedAt: now };
}

/** Pulls exercise b next to exercise a, and the two alternate set by set. */
export function supersetWith(s: SessionLog, a: number, b: number, now: number): SessionLog {
  if (a === b || !s.plan[a] || !s.plan[b]) return s;
  const used = new Set(s.plan.map((x) => x.group).filter(Boolean));
  const group = s.plan[a].group ?? 'abcdefghijklmnopqrstuvwxyz'.split('').find((g) => !used.has(g)) ?? `g${now}`;
  const plan = structuredClone(s.plan);
  const [item] = plan.splice(b, 1);
  const at = b < a ? a - 1 : a;
  const end = blockOf(plan, at)[1];
  plan[at].group = group;
  plan.splice(end + 1, 0, { ...item, group });
  return { ...s, plan: normalizeGroups(plan), updatedAt: now };
}

/** Swaps the order of the exercises inside the superset exercise i belongs to. */
export function flipSuperset(s: SessionLog, i: number, now: number): SessionLog {
  const [a, b] = blockOf(s.plan, i);
  if (b === a) return s;
  const plan = [...s.plan];
  const block = plan.slice(a, b + 1).reverse();
  plan.splice(a, block.length, ...block);
  return { ...s, plan, updatedAt: now };
}

/** Takes exercise i out of its superset; it runs right after the others. */
export function leaveSuperset(s: SessionLog, i: number, now: number): SessionLog {
  if (!s.plan[i]?.group) return s;
  const b = blockOf(s.plan, i)[1];
  const plan = [...s.plan];
  const [item] = plan.splice(i, 1);
  plan.splice(b, 0, { ...item, group: undefined });
  return { ...s, plan: normalizeGroups(plan), updatedAt: now };
}

export function restFor(s: SessionLog, st: Step, next: Step | null): number {
  const ex = s.plan[st.ex];
  const ps = ex.sets[st.set];
  if (next && ex.group && s.plan[next.ex].group === ex.group && next.ex > st.ex) return 0;
  const base = EXERCISES[ex.exId]?.rest ?? 90;
  if (ps.type === 'ramp') return Math.min(120, base);
  if (ps.type === 'test') return 300;
  if (ps.type === 'work' || ps.type === 'drop') return Math.round((base * 0.8) / 15) * 15;
  return base;
}

export interface FormRead {
  delta: number;
  level: 'keep' | 'lighter' | 'light';
  multiplier: number;
  message: string;
  basis: 'history' | 'plan';
}

function median(v: number[]): number {
  const a = [...v].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/**
 * Reads the fixed reference load against the median of the last four times, or the plan.
 * Every RPE is first brought back, with the chart, to the load and reps asked today:
 * a heavier bar than asked must not read as a bad day.
 */
export function readForm(s: SessionLog, st: Step, set: { load: number; reps: number; rpe?: number }, history: SessionLog[], tm: Record<LiftKey, number>): FormRead | null {
  const ps = plannedAt(s, st);
  if (!ps.ref || ps.rpe === undefined || set.rpe === undefined) return null;
  const exId = s.plan[st.ex].exId;
  const def = EXERCISES[exId];
  const lift = def?.lift ?? def?.tm;
  const max = lift ? tm[lift] : 0;
  const asked = ps.pct !== undefined ? prefill(s, st, tm, history).load : 0;
  const atAsked = (load: number, reps: number, rpe: number) =>
    max > 0 && asked > 0 && load > 0 ? rpe - (exactRpe(reps, (load / max) * 100) - exactRpe(ps.reps, (asked / max) * 100)) : rpe;
  const past = history
    .flatMap((h) => h.sets.filter((x) => x.exId === exId && x.rpe !== undefined && h.plan.some((e) => e.sets.some((p) => p.id === x.plannedId && p.ref))))
    .map((x) => atAsked(x.load, x.reps, x.rpe as number));
  const useHistory = past.length >= 4;
  const reference = useHistory ? median(past.slice(-4)) : ps.rpe;
  const delta = atAsked(set.load, set.reps, set.rpe) - reference;
  const basis = useHistory ? ('history' as const) : ('plan' as const);
  if (delta >= 2) {
    return { delta, level: 'light', multiplier: 0.875, basis, message: 'Barre lourde aujourd\'hui. Je te propose −12,5 % sur la suite, avec 3 reps en réserve.' };
  }
  if (delta >= 1) {
    return { delta, level: 'lighter', multiplier: 0.965, basis, message: 'Un peu plus dur que prévu. Je te propose −3,5 % sur la suite.' };
  }
  return { delta, level: 'keep', multiplier: 1, basis, message: 'La barre monte comme prévu. Plan maintenu.' };
}

export function applyAdjust(s: SessionLog, exId: string, multiplier: number, now: number): SessionLog {
  return { ...s, adjust: { ...s.adjust, [exId]: multiplier }, updatedAt: now };
}

export function finishSession(s: SessionLog, post: PostCheck | undefined, now: number, history: SessionLog[], best: Record<LiftKey, number>): SessionLog {
  return {
    ...s,
    status: 'done',
    endedAt: now,
    post,
    restUntil: undefined,
    restTotal: undefined,
    prs: detectPRs(s.sets, history, best, s.block),
    updatedAt: now,
  };
}

export function durationMin(s: SessionLog): number {
  return Math.max(1, Math.round(((s.endedAt ?? s.updatedAt) - s.startedAt) / 60_000));
}

/** Warm-up ladder shown before the first set of a heavy barbell exercise. */
export function warmupLadder(firstLoad: number): { load: number; reps: number }[] {
  const rows: { load: number; reps: number }[] = [{ load: 20, reps: 8 }];
  for (const [pct, reps] of [[0.5, 5], [0.7, 3]] as const) {
    const load = floorLoad(firstLoad * pct);
    if (load > rows[rows.length - 1].load) rows.push({ load, reps });
  }
  return rows;
}
