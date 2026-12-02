import React, { useEffect, useMemo, useRef, useState } from 'react';
import { deleteSession, doneSessions, flush, isStale, saveSession, updateProfile, useApp } from '../state/store';
import type { EquipKind, LiftKey, PlannedSet, PostCheck, PreCheck, SessionLog } from '../core/types';
import {
  addSet,
  applyAdjust,
  blockOf,
  currentStep,
  doLater,
  doNow,
  durationMin,
  finishSession,
  flipSuperset,
  lastTime,
  isDone,
  leaveSuperset,
  logSet,
  peekNext,
  pendingExercises,
  pickScheme,
  prefill,
  progress,
  readForm,
  replaceExercise,
  restFor,
  skipExercise,
  supersetWith,
  undoLast,
  warmupLadder,
  type FormRead,
  type Step,
} from '../core/session';
import { detectPRs, e1rm, LIFT_LABEL, platesPerSide, tonnage } from '../core/lifting';
import { effortText, plural, repsText, SET_LABEL } from '../core/labels';
import { CUES, EXERCISES, REPLACEMENTS } from '../data/exercises';
import { pickable } from '../core/edit';
import { Choice, int, Keypad, kg, MultiChoice, Sheet, SheetHead } from '../ui/controls';
import { IconArrowRight, IconCheck, IconClose, IconDown, IconLink, IconList, IconMore, IconPlus, IconSkip, IconSwap, IconUndo } from '../ui/icons';
import { loadValues, rowHeight, Wheel } from '../ui/Wheel';
import { beep, haptic, prepareAudio, success } from '../ui/sound';

const MAX_LOAD: Record<EquipKind, number> = { barbell: 320, smith: 260, machine: 300, cable: 160, dumbbell: 80, bodyweight: 100 };
const REPS = Array.from({ length: 31 }, (_, i) => i);
const LEFT = [0, 1, 2, 3, 4, 5];
const repsFormat = (n: number) => String(n);
/** One-arm and one-leg work: dumbbells, and cables or machines done one side at a time. */
const sidedKind = (kind: EquipKind, name: string) => kind === 'dumbbell' || ((kind === 'cable' || kind === 'machine') && /unilat/i.test(name));

type Entry = { load: number; reps: number; rpe?: number; left?: number; right?: number; repsLeft?: number; repsRight?: number };
type MenuView = 'main' | 'swap' | 'abandon' | 'now' | 'superset';

/** "8" or "8 / 7" (left first) when each side did its own reps. */
const repsOf = (x: { reps: number; repsLeft?: number; repsRight?: number }) => (x.repsLeft !== undefined && x.repsRight !== undefined ? `${x.repsLeft} / ${x.repsRight}` : String(x.reps));
const shortDate = (d?: string) => (d ? `${d.slice(8, 10)}/${d.slice(5, 7)}` : '');
const fold = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
/** "il en restait 2", "échec", or nothing. */
const leftText = (rpe?: number) => (rpe === undefined ? '' : rpe >= 10 ? 'échec' : `reste ${Math.min(5, Math.round(10 - rpe))}${10 - rpe >= 5 ? '+' : ''}`);

/** "12/11 · 50 kg × 8, 8, 7": the last time he did an exercise. */
function lastSummary(exId: string, history: SessionLog[]): string {
  const { sets, date } = lastTime(exId, history);
  if (!sets.length) return 'Jamais fait';
  const loads = [...new Set(sets.map((x) => loadOf(x)))];
  const reps = sets.map(repsOf).join(', ');
  return `${shortDate(date)} · ${loads.length === 1 ? `${loads[0]} kg × ${reps}` : sets.map((x) => `${loadOf(x)}×${repsOf(x)}`).join(', ')}`;
}

/** "14 × 10", or "12 / 14 × 10" with a load per side (left first). */
const loadOf = (x: { load: number; left?: number; right?: number }) => (x.left !== undefined && x.right !== undefined ? `${kg(x.left)} / ${kg(x.right)}` : kg(x.load));

function clock(ms: number) {
  const t = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

function useNow(active: boolean, every = 250) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(id);
  }, [active, every]);
  return now;
}

function useWakeLock() {
  useEffect(() => {
    let lock: { release(): Promise<void> } | undefined;
    const ask = async () => {
      try {
        lock = await (navigator as unknown as { wakeLock?: { request(t: string): Promise<{ release(): Promise<void> }> } }).wakeLock?.request('screen');
      } catch {
        lock = undefined;
      }
    };
    void ask();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void ask();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      void lock?.release().catch(() => undefined);
    };
  }, []);
}

export function SessionScreen({ onClose }: { onClose(): void }) {
  const sessions = useApp((r) => r.data.sessions);
  const profile = useApp((r) => r.data.profile);
  const s = useMemo(() => Object.values(sessions).find((x) => x.status === 'active'), [sessions]);
  useWakeLock();
  if (!s || !profile) return null;
  return <Running key={s.id} s={s} onClose={onClose} />;
}

interface Note {
  text?: string;
  form?: FormRead;
  exId?: string;
}

function Running({ s, onClose }: { s: SessionLog; onClose(): void }) {
  const data = useApp((r) => r.data);
  const profile = data.profile!;
  const history = useMemo(() => doneSessions(data), [data.sessions]);
  const [editing, setEditing] = useState<Step | null>(null);
  const [menu, setMenu] = useState<MenuView | null>(null);
  const [overview, setOverview] = useState(false);
  const [ending, setEnding] = useState(() => isStale(s));
  const [note, setNote] = useState<Note>({});
  const [flash, setFlash] = useState(0);
  const resting = !!s.restUntil;
  const now = useNow(true, resting ? 200 : 15_000);
  const step = currentStep(s);
  const active = editing ?? step;
  const restLeft = s.restUntil ? s.restUntil - now : 0;
  const ended = useRef(0);
  const lastTap = useRef(0);
  const order = s.plan.map((e) => e.exId).join('|');

  /** The order changed: a set being edited points to another exercise now. */
  useEffect(() => setEditing(null), [order]);

  useEffect(() => {
    if (s.restUntil && restLeft <= 0 && ended.current !== s.restUntil) {
      ended.current = s.restUntil;
      if (restLeft > -3000) beep();
      saveSession({ ...s, restUntil: undefined, restTotal: undefined, updatedAt: Date.now() });
    }
  }, [restLeft, s]);

  function validate(st: Step, entry: Entry) {
    const t = Date.now();
    const wasEditing = !!editing;
    if (!wasEditing && t - lastTap.current < 700) return;
    lastTap.current = t;
    prepareAudio();
    haptic();
    let next = logSet(s, st, entry, t);
    setEditing(null);
    if (wasEditing) {
      saveSession(next);
      return;
    }
    success();
    setFlash((f) => f + 1);
    const nextStep = currentStep(next);
    const rest = nextStep ? restFor(next, st, nextStep) : 0;
    next = rest > 0 ? { ...next, restUntil: t + rest * 1000, restTotal: rest } : { ...next, restUntil: undefined, restTotal: undefined };
    saveSession(next);

    const exId = s.plan[st.ex].exId;
    const def = EXERCISES[exId];
    const form = readForm(s, st, entry, history, profile.tm) ?? undefined;
    const est = def?.lift ? e1rm(entry.load, entry.reps, entry.rpe) : null;
    let text: string | undefined;
    if (est && def?.lift) {
      const value = Math.round(est.value * 2) / 2;
      text = est.value > profile.best[def.lift] ? `Max estimé ${kg(value)} kg, au-dessus de ton meilleur` : `Max estimé ${kg(value)} kg`;
    }
    setNote({ text, form: form && form.level !== 'keep' ? form : undefined, exId });
  }

  const { done, total } = progress(s);
  const showFinish = ending || (!step && !editing);

  return (
    <div className="session" data-resting={resting ? 'true' : undefined}>
      <header className="s-top">
        <button type="button" className="round" onClick={onClose} aria-label="Réduire la séance">
          <IconDown size={20} />
        </button>
        <div className="s-progress" role="progressbar" aria-valuenow={done} aria-valuemax={total} aria-label="Progression de la séance">
          <span className="num">
            {done} / {total} {plural(total, 'série')}
          </span>
          <i>
            <b style={{ transform: `scaleX(${total ? done / total : 0})` }} />
          </i>
        </div>
        <button type="button" className="round" onClick={() => setOverview(true)} aria-label="Voir toute la séance">
          <IconList size={20} />
        </button>
        <button type="button" className="round" onClick={() => setMenu('main')} aria-label="Options de la séance">
          <IconMore size={20} />
        </button>
      </header>

      {showFinish ? (
        <Finish s={s} history={history} onBack={step ? () => setEnding(false) : undefined} onClose={onClose} />
      ) : (
        <>
          <div className="s-hero">
            <ExerciseMap s={s} current={active?.ex ?? 0} />
            {resting && restLeft > 0 ? (
              <RestRing
                left={restLeft}
                total={(s.restTotal ?? 1) * 1000}
                text={note.text}
                onShift={(d) => saveSession({ ...s, restUntil: (s.restUntil ?? 0) + d * 1000, restTotal: Math.max(1, (s.restTotal ?? 0) + d), updatedAt: Date.now() })}
                onSkip={() => saveSession({ ...s, restUntil: undefined, restTotal: undefined, updatedAt: Date.now() })}
              />
            ) : active ? (
              <Guide s={s} st={active} history={history} tm={profile.tm} />
            ) : null}
            {note.form && note.exId ? (
              <div className="s-form">
                <p>{note.form.message}</p>
                <div>
                  <button type="button" className="btn ghost small" onClick={() => setNote({ text: note.text })}>
                    Garder le plan
                  </button>
                  <button
                    type="button"
                    className="btn primary small"
                    onClick={() => {
                      saveSession(applyAdjust(s, note.exId as string, note.form!.multiplier, Date.now()));
                      setNote({ text: 'Charges ajustées pour la suite.' });
                    }}
                  >
                    Alléger
                  </button>
                </div>
              </div>
            ) : null}
          </div>
          {active ? (
            <SetCard key={s.plan[active.ex].sets[active.set].id + (editing ? '-e' : '')} s={s} st={active} editing={!!editing} tm={profile.tm} history={history} flash={flash} onValidate={validate} onCancelEdit={() => setEditing(null)} onEdit={setEditing} onMenu={setMenu} />
          ) : null}
        </>
      )}

      <Sheet open={!!menu} onClose={() => setMenu(null)} label="Options de la séance">
        {menu ? <SessionMenu key={menu} start={menu} s={s} step={active} history={history} onClose={() => setMenu(null)} onEnd={() => { setMenu(null); setEditing(null); setEnding(true); }} onAbandon={() => { deleteSession(s.id); onClose(); }} /> : null}
      </Sheet>
      <Sheet open={overview} onClose={() => setOverview(false)} label="Toute la séance" full>
        <SheetHead title={s.title} onClose={() => setOverview(false)} />
        <Overview s={s} current={active?.ex} onEdit={(st) => { setEditing(st); setOverview(false); }} />
      </Sheet>
    </div>
  );
}

function ExerciseMap({ s, current }: { s: SessionLog; current: number }) {
  const box = useRef<HTMLOListElement>(null);
  useEffect(() => {
    box.current?.querySelector('[data-now]')?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  }, [current]);
  return (
    <ol className="s-map" ref={box} aria-label="Exercices de la séance">
      {s.plan.map((e, i) => {
        const finished = e.sets.every((x) => isDone(s, x.id) || s.skipped.includes(x.id));
        return (
          <li key={`${e.exId}-${i}`} data-now={i === current ? 'true' : undefined} data-done={finished ? 'true' : undefined}>
            {finished ? <IconCheck size={14} /> : null}
            {EXERCISES[e.exId]?.name ?? e.exId}
          </li>
        );
      })}
    </ol>
  );
}

function Guide({ s, st, history, tm }: { s: SessionLog; st: Step; history: SessionLog[]; tm: Record<LiftKey, number> }) {
  const ex = s.plan[st.ex];
  const p = ex.sets[st.set];
  const def = EXERCISES[ex.exId];
  const init = useMemo(() => prefill(s, st, tm, history), [p.id, s.adjust[ex.exId]]);
  const isBar = def?.kind === 'barbell';
  const first = st.set === 0 && !s.sets.some((x) => x.exId === ex.exId);
  const warm = isBar && (def?.lift || def?.tm) && first && p.pct !== undefined ? warmupLadder(init.load) : null;
  const next = peekNext(s, st);
  const nextName = next && next.ex !== st.ex ? EXERCISES[s.plan[next.ex].exId]?.name : undefined;
  const adjusted = (s.adjust[ex.exId] ?? 1) < 1 && p.type !== 'ramp';
  const lines = [ex.schemes ? undefined : ex.note, first ? CUES[ex.exId] : undefined, init.hint, adjusted ? 'Charge allégée pour aujourd\'hui.' : undefined].filter(Boolean) as string[];
  return (
    <div className="s-guide">
      {warm ? (
        <div className="s-warm">
          <b>Échauffe-toi d'abord</b>
          <span className="num">{warm.map((w) => `${kg(w.load)} × ${w.reps}`).join('   ·   ')}</span>
        </div>
      ) : null}
      {lines.slice(0, 2).map((l) => (
        <p key={l}>{l}</p>
      ))}
      {nextName ? <p className="s-next">Après cette série : {nextName}</p> : null}
    </div>
  );
}

function RestRing({ left, total, text, onShift, onSkip }: { left: number; total: number; text?: string; onShift(d: number): void; onSkip(): void }) {
  const size = window.innerHeight < 720 ? 104 : 164;
  const r = (size - 12) / 2;
  const c = 2 * Math.PI * r;
  const ratio = Math.min(1, Math.max(0, left / total));
  return (
    <div className="s-rest">
      <div className="s-rest-main">
        <button type="button" className="s-shift" onClick={() => onShift(-30)} aria-label="30 secondes de moins">
          −30
        </button>
        <div className="s-ring" style={{ width: size, height: size }} role="timer" aria-label="Temps de repos restant">
          <svg width={size} height={size} aria-hidden="true">
            <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(255,255,255,.1)" strokeWidth="9" />
            <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--mint)" strokeWidth="9" strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - ratio)} transform={`rotate(-90 ${size / 2} ${size / 2})`} className="s-ring-value" />
          </svg>
          <span>
            <b className="num">{clock(left)}</b>
            <small>repos</small>
          </span>
        </div>
        <button type="button" className="s-shift" onClick={() => onShift(30)} aria-label="30 secondes de plus">
          +30
        </button>
      </div>
      {text ? <p>{text}</p> : null}
      <button type="button" className="s-skip" onClick={onSkip}>
        Passer le repos
      </button>
    </div>
  );
}

function SetCard({
  s,
  st,
  editing,
  tm,
  history,
  flash,
  onValidate,
  onCancelEdit,
  onEdit,
  onMenu,
}: {
  s: SessionLog;
  st: Step;
  editing: boolean;
  tm: Record<LiftKey, number>;
  history: SessionLog[];
  flash: number;
  onValidate(st: Step, e: Entry): void;
  onCancelEdit(): void;
  onEdit(st: Step): void;
  onMenu(v: MenuView): void;
}) {
  const ex = s.plan[st.ex];
  const p = ex.sets[st.set];
  const def = EXERCISES[ex.exId];
  const logged = s.sets.find((x) => x.plannedId === p.id);
  const init = useMemo(() => prefill(s, st, tm, history), [p.id, s.adjust[ex.exId]]);
  const [load, setLoad] = useState(logged?.load ?? init.load);
  const [reps, setReps] = useState(logged?.reps ?? init.reps);
  const [rpe, setRpe] = useState<number | undefined>(logged?.rpe ?? (p.rpe === 10 ? 10 : undefined));
  const [pad, setPad] = useState<'load' | 'left' | 'right' | 'reps' | 'repsL' | 'repsR' | null>(null);
  const [repsL, setRepsL] = useState(logged?.repsLeft ?? init.repsLeft ?? logged?.reps ?? init.reps);
  const [repsR, setRepsR] = useState(logged?.repsRight ?? init.repsRight ?? logged?.reps ?? init.reps);
  const kind = def?.kind ?? 'machine';
  const step = def?.step ?? 2.5;
  const oneSide = /unilat/i.test(`${def?.name ?? ''} ${ex.note ?? ''}`);
  const canSides = oneSide || sidedKind(kind, def?.name ?? '') || init.right !== undefined || logged?.right !== undefined || logged?.repsLeft !== undefined;
  const [sides, setSides] = useState(
    canSides && (logged ? logged.right !== undefined || logged.repsLeft !== undefined : init.right !== undefined || init.repsLeft !== undefined || oneSide),
  );
  const [split, setSplit] = useState(logged ? logged.left !== undefined && logged.left !== logged.right : init.left !== undefined && init.left !== init.right);
  const [left, setLeft] = useState(logged?.left ?? init.left ?? load);
  const [right, setRight] = useState(logged?.right ?? init.right ?? load);
  const offOf = (v: number) => (Math.abs(v / step - Math.round(v / step)) > 1e-6 || v > MAX_LOAD[kind] ? v : 0);
  const grid = useMemo(() => loadValues(step, MAX_LOAD[kind], offOf(load)), [step, kind, offOf(load)]);
  const gridL = useMemo(() => loadValues(step, MAX_LOAD[kind], offOf(left)), [step, kind, offOf(left)]);
  const gridR = useMemo(() => loadValues(step, MAX_LOAD[kind], offOf(right)), [step, kind, offOf(right)]);
  const row = useMemo(() => (window.innerHeight < 900 ? Math.min(rowHeight(), 30) : 36), []);
  const effort = p.type !== 'ramp';

  useEffect(() => {
    if (logged) return;
    setLoad(init.load);
    setLeft(init.left ?? init.load);
    setRight(init.right ?? init.load);
  }, [init.load]);

  const toggleSides = () => {
    if (!sides) {
      setRepsL(reps);
      setRepsR(reps);
    } else setReps(Math.min(repsL, repsR));
    setSides(!sides);
  };
  const toggleSplit = () => {
    if (split) setLoad(Math.min(left, right));
    else {
      setLeft(load);
      setRight(load);
    }
    setSplit(!split);
  };
  const entry = (): Entry => {
    const r = effort ? rpe : undefined;
    if (!sides) return { load, reps, rpe: r };
    const both = { reps: Math.min(repsL, repsR), repsLeft: repsL, repsRight: repsR, rpe: r };
    return split ? { load: Math.min(left, right), left, right, ...both } : { load, ...both };
  };
  const aimReps = sides ? `${init.repsLeft ?? init.reps} / ${init.repsRight ?? init.reps}` : String(init.reps);
  const aimLoad = init.left !== undefined && init.right !== undefined && init.left !== init.right ? `${kg(init.left)} / ${kg(init.right)}` : kg(init.load);

  const body = kind === 'bodyweight';
  const plates = kind === 'barbell' && load >= 20 ? platesPerSide(load) : null;
  const typeLabel = SET_LABEL[p.type];
  const range = p.max ? 'max de reps' : `${repsText(p.reps, p.repsMax)} ${plural(p.repsMax ?? p.reps, 'rep')}`;
  const others = ex.sets.length;

  return (
    <aside className="setcard" aria-label="Série en cours">
      <div className="setcard-head">
        <div>
          <h2>{def?.name ?? ex.exId}</h2>
          <p>
            Série {st.set + 1} sur {others}
            {typeLabel ? ` · ${typeLabel}` : ''}
            {ex.group ? ' · Superset' : ''}
          </p>
        </div>
        {canSides ? (
          <div className="side-chips">
            <button type="button" className={`side-chip${sides ? ' on' : ''}`} aria-pressed={sides} onClick={toggleSides}>
              Gauche / droite
            </button>
            {sides ? (
              <button type="button" className={`side-chip${split ? ' on' : ''}`} aria-pressed={split} onClick={toggleSplit}>
                Poids ≠
              </button>
            ) : null}
          </div>
        ) : null}
        {editing ? (
          <button type="button" className="round" onClick={onCancelEdit} aria-label="Annuler la modification">
            <IconClose size={18} />
          </button>
        ) : null}
      </div>

      {ex.schemes && !editing && !s.sets.some((x) => x.exId === ex.exId) ? (
        <div className="setcard-scheme" role="radiogroup" aria-label="Séries selon ta séance de SBD">
          <span>Selon ta séance</span>
          <div>
            {ex.schemes.map((sc) => {
              const on = sc.sets === ex.sets.length && sc.reps === p.reps;
              return (
                <button key={`${sc.sets}x${sc.reps}`} type="button" role="radio" aria-checked={on} className={on ? 'on' : ''} onClick={() => saveSession(pickScheme(s, st.ex, sc, Date.now()))}>
                  {sc.sets} × {sc.reps}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {!editing ? (
        <div className="s-quick">
          <button type="button" onClick={() => onMenu('swap')}>
            <IconSwap size={16} /> Changer d'exo
          </button>
          <button type="button" onClick={() => onMenu('superset')}>
            <IconLink size={16} /> Superset
          </button>
          <button type="button" onClick={() => onMenu('now')}>
            <IconArrowRight size={16} /> Inverser
          </button>
        </div>
      ) : null}

      <PlanTable s={s} st={st} tm={tm} history={history} onEdit={onEdit} />

      <p className="setcard-goal">
        {p.max ? (
          <>
            Vise <b className="num">le max de reps</b>
          </>
        ) : (
          <>
            Vise <b className="num">{body && !init.load ? `${aimReps} reps` : `${aimLoad} kg × ${aimReps}`}</b>
            <span> · {range}</span>
          </>
        )}
        {p.rpe !== undefined && (p.rpe >= 10 || p.rpe < 9) ? <span> · {effortText(p.rpe)}</span> : null}
      </p>

      {sides && split ? (
        <div className="wheels four">
          <Wheel label="Kg G" values={gridL} value={left} onChange={setLeft} format={kg} onEdit={() => setPad('left')} row={row} />
          <Wheel label="Kg D" values={gridR} value={right} onChange={setRight} format={kg} onEdit={() => setPad('right')} row={row} />
          <Wheel label="Reps G" values={REPS} value={repsL} onChange={setRepsL} format={repsFormat} onEdit={() => setPad('repsL')} row={row} />
          <Wheel label="Reps D" values={REPS} value={repsR} onChange={setRepsR} format={repsFormat} onEdit={() => setPad('repsR')} row={row} />
        </div>
      ) : sides ? (
        <div className="wheels three">
          <Wheel label={body ? 'Lest (kg)' : 'Kilos'} values={grid} value={load} onChange={setLoad} format={kg} onEdit={() => setPad('load')} row={row} />
          <Wheel label="Reps gauche" values={REPS} value={repsL} onChange={setRepsL} format={repsFormat} onEdit={() => setPad('repsL')} row={row} />
          <Wheel label="Reps droite" values={REPS} value={repsR} onChange={setRepsR} format={repsFormat} onEdit={() => setPad('repsR')} row={row} />
        </div>
      ) : (
        <div className="wheels">
          <Wheel label={body ? 'Lest (kg)' : 'Kilos'} values={grid} value={load} onChange={setLoad} format={kg} onEdit={() => setPad('load')} row={row} />
          <Wheel label="Reps" values={REPS} value={reps} onChange={setReps} format={repsFormat} onEdit={() => setPad('reps')} row={row} />
        </div>
      )}

      {plates && plates.plates.length ? <p className="setcard-plates num">Par côté : {plates.plates.map(kg).join(' + ')}</p> : plates ? <p className="setcard-plates">Barre seule</p> : null}

      {effort ? (
        <div className="effort" role="radiogroup" aria-label="Reps qu'il te restait">
          <span>Il t'en restait</span>
          <div>
            {LEFT.map((n) => {
              const on = rpe !== undefined && Math.min(5, Math.round(10 - rpe)) === n;
              return (
                <button key={n} type="button" role="radio" aria-checked={on} className={on ? 'on' : ''} onClick={() => setRpe(on ? undefined : 10 - n)}>
                  {n === 0 ? 'Échec' : n === 5 ? '5+' : n}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      <button key={flash} type="button" className={`btn primary big${flash ? ' pulse' : ''}`} onClick={() => onValidate(st, entry())}>
        <IconCheck size={22} /> {editing ? 'Enregistrer' : entry().reps === 0 ? 'Série ratée' : 'Série faite'}
      </button>

      {pad ? (
        <Keypad
          title={pad === 'reps' ? 'Répétitions' : pad === 'repsL' ? 'Reps à gauche' : pad === 'repsR' ? 'Reps à droite' : pad === 'left' ? 'Côté gauche' : pad === 'right' ? 'Côté droit' : (def?.name ?? 'Charge')}
          unit={pad === 'reps' || pad === 'repsL' || pad === 'repsR' ? 'reps' : 'kg'}
          decimals={pad !== 'reps' && pad !== 'repsL' && pad !== 'repsR'}
          initial={pad === 'reps' ? reps : pad === 'repsL' ? repsL : pad === 'repsR' ? repsR : pad === 'left' ? left : pad === 'right' ? right : load}
          onCancel={() => setPad(null)}
          onDone={(n) => {
            if (pad === 'load') setLoad(n);
            else if (pad === 'left') setLeft(n);
            else if (pad === 'right') setRight(n);
            else if (pad === 'repsL') setRepsL(Math.min(30, Math.round(n)));
            else if (pad === 'repsR') setRepsR(Math.min(30, Math.round(n)));
            else setReps(Math.min(30, Math.round(n)));
            setPad(null);
          }}
        />
      ) : null}
    </aside>
  );
}

const p0Label = (p: PlannedSet) => (p.type === 'top' ? 'lourde' : 'vise');

/** Each set of the exercise: what he did last time, and what he aims for today, or did. */
function PlanTable({ s, st, tm, history, onEdit }: { s: SessionLog; st: Step; tm: Record<LiftKey, number>; history: SessionLog[]; onEdit(st: Step): void }) {
  const ex = s.plan[st.ex];
  const last = useMemo(() => lastTime(ex.exId, history), [ex.exId, history]);
  const aims = useMemo(() => ex.sets.map((_, i) => prefill(s, { ex: st.ex, set: i }, tm, history)), [s.sets, ex, s.adjust[ex.exId], history]);
  const body = EXERCISES[ex.exId]?.kind === 'bodyweight';
  const cell = (x: { load: number; reps: number; left?: number; right?: number; repsLeft?: number; repsRight?: number }) => (
    <>
      <b className="num">{repsOf(x)}</b>
      <small className="num">{body && !x.load ? 'reps' : `${loadOf(x)} kg`}</small>
    </>
  );
  const cols = { gridTemplateColumns: `46px repeat(${ex.sets.length}, minmax(0, 1fr))` };
  return (
    <div className="ptable">
      <div className="pt-row pt-last" style={cols}>
        <p className="pt-label">
          Avant
          <small>{last.sets.length ? shortDate(last.date) : 'jamais'}</small>
        </p>
        {ex.sets.map((p, i) => {
          const x = last.sets[i];
          return (
            <span key={p.id} data-now={i === st.set ? 'true' : undefined}>
              {x ? (
                <>
                  {cell(x)}
                  {x.rpe !== undefined ? <em>{leftText(x.rpe)}</em> : null}
                </>
              ) : (
                <small>—</small>
              )}
            </span>
          );
        })}
      </div>
      <div className="pt-row pt-today" style={cols}>
        <p className="pt-label">
          Auj.
          <small>{p0Label(ex.sets[st.set])}</small>
        </p>
        {ex.sets.map((p, i) => {
          const log = s.sets.find((y) => y.plannedId === p.id);
          const skipped = s.skipped.includes(p.id);
          const state = log ? (log.failed ? 'failed' : 'done') : i === st.set ? 'now' : skipped ? 'skip' : 'todo';
          return (
            <button key={p.id} type="button" data-state={state} disabled={!log || i === st.set} onClick={() => onEdit({ ex: st.ex, set: i })} aria-label={log ? `Modifier la série ${i + 1}` : `Objectif série ${i + 1}`}>
              {log ? (
                <>
                  {cell(log)}
                  {log.rpe !== undefined ? <em>{leftText(log.rpe)}</em> : null}
                </>
              ) : skipped ? (
                <small>passée</small>
              ) : p.max ? (
                <>
                  <b>max</b>
                  <small className="num">{aims[i].load ? `${kg(aims[i].load)} kg` : 'reps'}</small>
                </>
              ) : (
                cell({ ...aims[i], reps: aims[i].reps })
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Overview({ s, current, onEdit }: { s: SessionLog; current?: number; onEdit(st: Step): void }) {
  /** Time from the set before to this one: his real rest, plus the set itself. */
  const gaps = useMemo(() => {
    const byTime = [...s.sets].sort((a, b) => a.at - b.at);
    return new Map(byTime.map((x, i) => [x.plannedId, i ? x.at - byTime[i - 1].at : 0]));
  }, [s.sets]);
  return (
    <div className="overview">
      {s.plan.map((e, i) => (
        <section key={`${e.exId}-${i}`} data-now={current === i ? 'true' : undefined}>
          <h3>
            {EXERCISES[e.exId]?.name ?? e.exId}
            {e.group ? <small>Superset</small> : null}
          </h3>
          <ul>
            {e.sets.map((p, j) => {
              const log = s.sets.find((x) => x.plannedId === p.id);
              const skipped = s.skipped.includes(p.id);
              return (
                <li key={p.id}>
                  <button type="button" disabled={!log} onClick={() => onEdit({ ex: i, set: j })}>
                    <span>{SET_LABEL[p.type] || `Série ${j + 1}`}</span>
                    <span className="num">
                      {log ? (log.load || log.right ? `${loadOf(log)} kg × ${repsOf(log)}` : `${repsOf(log)} ${plural(log.reps, 'rep')}`) : skipped ? 'Passée' : <Planned p={p} />}
                      {log && log.rpe !== undefined ? ` · ${leftText(log.rpe)}` : ''}
                      {log && gaps.get(p.id) ? <small className="ov-gap"> · +{clock(gaps.get(p.id) as number)}</small> : null}
                    </span>
                    {log ? <IconCheck size={16} /> : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

const Planned = ({ p }: { p: PlannedSet }) => <>{p.max ? 'max de reps' : `${repsText(p.reps, p.repsMax)} ${plural(p.repsMax ?? p.reps, 'rep')}`}</>;

function SessionMenu({ s, step, start, history, onClose, onEnd, onAbandon }: { s: SessionLog; step: Step | null; start: MenuView; history: SessionLog[]; onClose(): void; onEnd(): void; onAbandon(): void }) {
  const [view, setView] = useState<MenuView>(start);
  const [q, setQ] = useState('');
  const found = useMemo(() => {
    const f = fold(q.trim());
    const all = pickable().filter((e) => e.id !== s.plan[step?.ex ?? -1]?.exId);
    if (!f) return (REPLACEMENTS[s.plan[step?.ex ?? -1]?.exId ?? ''] ?? []).filter((id) => EXERCISES[id]).map((id) => EXERCISES[id]);
    return all.filter((e) => fold(e.name).includes(f)).slice(0, 30);
  }, [q, step?.ex, s.plan]);
  const ex = step ? s.plan[step.ex] : null;
  const name = ex ? EXERCISES[ex.exId]?.name : '';
  const others = step ? pendingExercises(s, step.ex) : [];
  const block = step ? blockOf(s.plan, step.ex) : null;
  const run = (next: SessionLog) => {
    saveSession(next);
    onClose();
  };
  const pick = (title: string, hint: string, onPick: (i: number) => void, extra?: React.ReactNode) => (
    <div className="menu">
      <h3>{title}</h3>
      <p>{hint}</p>
      {extra}
      {!others.length ? <p>Plus d'autre exo à faire dans cette séance.</p> : null}
      {others.map((i) => {
        const e = s.plan[i];
        const left = e.sets.filter((x) => !isDone(s, x.id) && !s.skipped.includes(x.id)).length;
        return (
          <button key={`${e.exId}-${i}`} type="button" onClick={() => onPick(i)}>
            <span>{EXERCISES[e.exId]?.name ?? e.exId}</span>
            <small className="num">
              {left} {plural(left, 'série')}
            </small>
          </button>
        );
      })}
    </div>
  );
  const flip =
    step && ex?.group && block && block[1] > block[0] ? (
      <button type="button" onClick={() => run(flipSuperset(s, step.ex, Date.now()))}>
        <IconSwap size={20} /> Inverser l'ordre du superset
      </button>
    ) : null;
  if (view === 'now' && step) {
    return pick('Quel exo maintenant ?', `Il passe devant. ${name} vient juste après.`, (i) => run(doNow(s, i, Date.now())), flip);
  }
  if (view === 'superset' && step) {
    return pick(
      `Superset avec ${name}`,
      'Vous alternez série par série, sans repos entre les deux.',
      (i) => run(supersetWith(s, step.ex, i, Date.now())),
      ex?.group ? (
        <>
          {flip}
          <button type="button" onClick={() => run(leaveSuperset(s, step.ex, Date.now()))}>
            <IconLink size={20} /> Sortir {name} du superset
          </button>
        </>
      ) : null,
    );
  }
  if (view === 'swap' && step) {
    return (
      <div className="menu">
        <h3>Remplacer {name}</h3>
        <input className="menu-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Tape le nom d'un exo" aria-label="Chercher un exercice" autoFocus />
        {!q.trim() && found.length ? <p>Suggestions</p> : null}
        {q.trim() && !found.length ? <p>Aucun exo ne s'appelle comme ça.</p> : null}
        {found.map((e) => (
          <button key={e.id} type="button" className="menu-ex" onClick={() => { saveSession(replaceExercise(s, step.ex, e.id, Date.now())); onClose(); }}>
            <span>{e.name}</span>
            <small className="num">{lastSummary(e.id, history)}</small>
          </button>
        ))}
      </div>
    );
  }
  if (view === 'abandon') {
    return (
      <div className="menu">
        <h3>Supprimer cette séance ?</h3>
        <p>
          {s.sets.length} {plural(s.sets.length, 'série notée', 'séries notées')} {plural(s.sets.length, 'sera perdue', 'seront perdues')}.
        </p>
        <button type="button" className="danger" onClick={onAbandon}>
          Supprimer la séance
        </button>
        <button type="button" onClick={() => setView('main')}>
          Garder
        </button>
      </div>
    );
  }
  return (
    <div className="menu">
      {s.sets.length ? (
        <button type="button" onClick={() => { saveSession(undoLast(s, Date.now())); onClose(); }}>
          <IconUndo size={20} /> Annuler la dernière série
        </button>
      ) : null}
      {step ? (
        <button type="button" onClick={() => { saveSession(addSet(s, step.ex, Date.now())); onClose(); }}>
          <IconPlus size={20} /> Ajouter une série
        </button>
      ) : null}
      {step && others.length ? (
        <button type="button" onClick={() => setView('now')}>
          <IconArrowRight size={20} /> Machine prise : faire un autre exo
        </button>
      ) : null}
      {step && others.length ? (
        <button type="button" onClick={() => run(doLater(s, step.ex, Date.now()))}>
          <IconDown size={20} /> Faire {block && block[1] > block[0] ? 'ce superset' : name} à la fin
        </button>
      ) : null}
      {step && others.length ? (
        <button type="button" onClick={() => setView('superset')}>
          <IconLink size={20} /> Superset avec un autre exo
        </button>
      ) : null}
      {step && ex?.group ? (
        <button type="button" onClick={() => run(leaveSuperset(s, step.ex, Date.now()))}>
          <IconLink size={20} /> Sortir {name} du superset
        </button>
      ) : null}
      {step ? (
        <button type="button" onClick={() => setView('swap')}>
          <IconSwap size={20} /> Remplacer {name}
        </button>
      ) : null}
      {step ? (
        <button type="button" onClick={() => { saveSession(skipExercise(s, step.ex, Date.now())); onClose(); }}>
          <IconSkip size={20} /> Passer {name}
        </button>
      ) : null}
      <button type="button" onClick={onEnd}>
        <IconCheck size={20} /> Terminer la séance
      </button>
      <button type="button" className="danger" onClick={() => setView('abandon')}>
        <IconClose size={20} /> Supprimer la séance
      </button>
    </div>
  );
}

const PAIN_ZONES = ['Bas du dos', 'Épaule', 'Coude', 'Genou', 'Hanche', 'Poignet', 'Pectoral', 'Autre'];

function Finish({ s, history, onBack, onClose }: { s: SessionLog; history: SessionLog[]; onBack?(): void; onClose(): void }) {
  const profile = useApp((r) => r.data.profile)!;
  const usual = profile.usualMeal;
  const prs = useMemo(() => detectPRs(s.sets, history, profile.best, s.block), [s.sets, history, profile.best, s.block]);
  const [hard, setHard] = useState<number>();
  const [vsPlan, setVs] = useState<number>();
  const [meal, setMeal] = useState<'usual' | 'other'>(usual ? 'usual' : 'other');
  const [mealDelay, setDelay] = useState<PreCheck['mealDelay']>('1-2');
  const [carbs, setCarbs] = useState<PreCheck['carbs']>('mid');
  const [caffeineMg, setCaf] = useState(profile.usualCaffeineMg ?? 0);
  const [pain, setPain] = useState<'no' | 'yes'>('no');
  const [zone, setZone] = useState<string[]>([]);
  const [level, setLevel] = useState<number>();
  const [ready, setReady] = useState(false);
  const ok = hard !== undefined && vsPlan !== undefined && (pain === 'no' || (zone.length > 0 && level !== undefined));

  useEffect(() => {
    const id = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(id);
  }, []);

  const finish = () => {
    const post: PostCheck = { srpe: hard as number, vsPlan: vsPlan as number, painZone: pain === 'yes' ? zone[0] : undefined, painLevel: pain === 'yes' ? level : undefined, unusual: [] };
    const pre: PreCheck = meal === 'usual' && usual ? { mealDelay: usual.mealDelay, carbs: usual.carbs, caffeineMg, food: usual.label, usual: true } : { mealDelay, carbs: mealDelay === 'fasted' ? 'low' : carbs, caffeineMg };
    const now = Date.now();
    // A session finished the next day ended at its last set, not now.
    saveSession({ ...finishSession(s, post, isStale(s, now) ? s.updatedAt : now, history, profile.best), pre: s.pre ?? pre, updatedAt: now });
    if (caffeineMg !== profile.usualCaffeineMg) updateProfile({ usualCaffeineMg: caffeineMg });
    void flush();
    onClose();
  };

  return (
    <div className={`finish${ready ? ' in' : ''}`}>
      <div className="finish-head">
        <span className="finish-check">
          <IconCheck size={30} />
        </span>
        <h1>Séance finie</h1>
        <p>{s.title}</p>
      </div>
      <dl className="finish-stats">
        <div>
          <dd className="num">{durationMin(s)}</dd>
          <dt>{plural(durationMin(s), 'minute')}</dt>
        </div>
        <div>
          <dd className="num">{s.sets.length}</dd>
          <dt>{plural(s.sets.length, 'série')}</dt>
        </div>
        <div>
          <dd className="num">{int(tonnage(s.sets))}</dd>
          <dt>kg soulevés</dt>
        </div>
      </dl>
      {prs.length ? (
        <ul className="finish-prs">
          {prs.map((p) => (
            <li key={p.lift + p.kind}>
              <strong>
                {p.kind === '1RM' ? 'Record' : 'Record estimé'} {LIFT_LABEL[p.lift]}
              </strong>
              <b className="num">{kg(Math.round(p.value * 2) / 2)} kg</b>
            </li>
          ))}
        </ul>
      ) : null}

      <section>
        <h2>Comment c'était ?</h2>
        <Choice<number> label="Dureté de la séance" columns={4} value={hard} onPick={setHard} options={[{ value: 3, label: 'Facile' }, { value: 5, label: 'Moyen' }, { value: 7, label: 'Dur' }, { value: 9, label: 'Très dur' }]} />
      </section>
      <section>
        <h2>Par rapport au plan ?</h2>
        <Choice<number> label="Par rapport au plan" columns={3} value={vsPlan} onPick={setVs} options={[{ value: 2, label: 'Moins bien' }, { value: 3, label: 'Comme prévu' }, { value: 4, label: 'Mieux' }]} />
      </section>
      <section>
        <h2>Avant la séance, tu as mangé ?</h2>
        {usual ? (
          <Choice<'usual' | 'other'> label="Repas" columns={2} value={meal} onPick={setMeal} options={[{ value: 'usual', label: 'Comme d\'hab', sub: usual.label }, { value: 'other', label: 'Autre chose' }]} />
        ) : null}
        {meal === 'other' ? (
          <div className="finish-more">
            <Choice<PreCheck['mealDelay']> label="Délai du dernier repas" columns={3} value={mealDelay} onPick={setDelay} options={[{ value: 'lt1', label: '− de 1 h' }, { value: '1-2', label: '1 à 2 h' }, { value: '2-3', label: '2 à 3 h' }, { value: '3-4', label: '3 à 4 h' }, { value: '4p', label: '+ de 4 h' }, { value: 'fasted', label: 'À jeun' }]} />
            {mealDelay !== 'fasted' ? <Choice<PreCheck['carbs']> label="Glucides" columns={3} value={carbs} onPick={setCarbs} options={[{ value: 'low', label: 'Peu de glucides' }, { value: 'mid', label: 'Moyen' }, { value: 'high', label: 'Beaucoup' }]} /> : null}
          </div>
        ) : null}
      </section>
      <section>
        <h2>Caféine ou pré-workout ?</h2>
        <Choice<number> label="Caféine" columns={4} value={caffeineMg} onPick={setCaf} options={[{ value: 0, label: 'Rien' }, { value: 100, label: '100 mg' }, { value: 200, label: '200 mg' }, { value: 300, label: '300 mg' }]} />
      </section>
      <section>
        <h2>Une douleur ?</h2>
        <Choice<'no' | 'yes'> label="Douleur" columns={2} value={pain} onPick={setPain} options={[{ value: 'no', label: 'Non' }, { value: 'yes', label: 'Oui' }]} />
        {pain === 'yes' ? (
          <div className="finish-more">
            <MultiChoice label="Zone" value={zone} onChange={(v) => setZone(v.slice(-1))} options={PAIN_ZONES} />
            <Choice<number> label="Intensité" columns={5} value={level} onPick={setLevel} options={[2, 4, 6, 8, 10].map((n) => ({ value: n, label: `${n}/10` }))} />
          </div>
        ) : null}
      </section>
      <div className="finish-actions">
        {onBack ? (
          <button type="button" className="btn ghost" onClick={onBack}>
            Revenir à la séance
          </button>
        ) : null}
        <button type="button" className="btn primary big" disabled={!ok} onClick={finish}>
          {ok ? 'Enregistrer' : 'Réponds aux questions'}
        </button>
      </div>
    </div>
  );
}
