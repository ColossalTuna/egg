// State for the inline mission optimizer in the Rockets tab. It lives in a store because switching tabs unmounts the
// panel.

import { defineStore } from 'pinia';
import { ref, shallowRef, watch } from 'vue';

import { ei, getLocalStorage, getSavedPlayerID, requestFirstContact, setLocalStorage } from 'lib';
import { isEffortLevel } from 'lib/mission-optimizer/effort';
import { readPlayerData, type PlayerData } from 'lib/mission-optimizer/player-data';
import type { OptimizerSolution } from 'lib/mission-optimizer/types';
import type { HumilityVisit } from 'lib/mission-optimizer/plan/read';
import { normalizeScheduleSettings } from 'lib/mission-optimizer/schedule-settings';

import { newVisitSettings, type GemsAnswered, type OptimizerVisitSettings } from '@/lib/humilityOptimizer';
import { useInitialStateStore } from './initialState';

const STORAGE_KEY = 'humility_optimizer';
const STORAGE_VERSION = 1;
// Visit ids are action ids, so each plan adds new ones and the oldest have to be dropped.
const MAX_STORED_VISITS = 40;

interface Persisted {
  version: number;
  // The settings changed last, for any visit. A visit without its own starts from these.
  template: OptimizerVisitSettings;
  visits: Record<string, OptimizerVisitSettings>;
}

/** An answer, with the question it was solved for, so the panel can tell when the inputs have changed since. */
export interface SolvedVisit extends GemsAnswered {
  visitId: string;
  /** The inputs it was solved for, without the gem budget. See `gemBudgetToAsk`. */
  question: string;
  /** `question` plus the gem budget, when the visit has one. */
  key: string;
  solution: OptimizerSolution;
  timeSeconds: number;
  player: PlayerData;
}

function normalize(stored: Partial<OptimizerVisitSettings> | undefined): OptimizerVisitSettings {
  const base = newVisitSettings();
  if (!stored || typeof stored !== 'object') return base;
  return {
    targetIds: Array.isArray(stored.targetIds) ? stored.targetIds.filter(id => typeof id === 'string') : [],
    duration: typeof stored.duration === 'string' ? stored.duration : base.duration,
    effort: isEffortLevel(stored.effort) ? stored.effort : base.effort,
    fuelBudget: stored.fuelBudget === 'full-tank' ? 'full-tank' : 'banked',
    gemLimit: stored.gemLimit === 'unlimited' ? 'unlimited' : 'plan',
    capCrafting: stored.capCrafting === true,
    ...normalizeScheduleSettings(stored),
  };
}

function load(): Persisted {
  const empty: Persisted = { version: STORAGE_VERSION, template: newVisitSettings(), visits: {} };
  const raw = getLocalStorage(STORAGE_KEY);
  if (!raw) return empty;
  try {
    const parsed = JSON.parse(raw) as Persisted;
    if (!parsed || parsed.version !== STORAGE_VERSION) return empty;
    const visits: Record<string, OptimizerVisitSettings> = {};
    for (const [id, value] of Object.entries(parsed.visits ?? {})) visits[id] = normalize(value);
    return { version: STORAGE_VERSION, template: normalize(parsed.template), visits };
  } catch {
    return empty;
  }
}

/**
 * A plan loaded from the library brings a redacted backup, which has the inventory but no launch history (for ship
 * levels) and no crafting progress. Only a save fetched from the game has those.
 */
function isFullBackup(backup: ei.IBackup | null): backup is ei.IBackup {
  return !!backup?.artifacts && !!backup.artifactsDb && !!backup.game;
}

export const useHumilityOptimizerStore = defineStore('humilityOptimizer', () => {
  const open = ref(false);
  const persisted = ref<Persisted>(load());

  watch(persisted, value => setLocalStorage(STORAGE_KEY, JSON.stringify(value)), { deep: true });

  /**
   * The visit's own settings, or the template. Must not write: computeds call it.
   *
   * The duration is not prefilled from the time the plan already spends in the visit, which is only the wait for the
   * habs to refill.
   */
  function settingsFor(visit: HumilityVisit): OptimizerVisitSettings {
    return persisted.value.visits[visit.visitId] ?? persisted.value.template;
  }

  /** Gives the visit its own copy of the settings it shows, so that changing another visit no longer changes them. */
  function pin(visit: HumilityVisit) {
    if (!persisted.value.visits[visit.visitId]) update(visit, {});
  }

  function update(visit: HumilityVisit, patch: Partial<OptimizerVisitSettings>) {
    const next = { ...settingsFor(visit), ...patch };
    const visits = { ...persisted.value.visits };
    // Delete and reinsert: the oldest entries are dropped first, and this one is now the newest.
    delete visits[visit.visitId];
    visits[visit.visitId] = next;
    const ids = Object.keys(visits);
    for (const stale of ids.slice(0, Math.max(0, ids.length - MAX_STORED_VISITS))) delete visits[stale];
    persisted.value = { version: STORAGE_VERSION, template: { ...next }, visits };
  }

  // Kept apart from the initial state's backup, which loading a library plan replaces with a redacted one.
  const player = shallowRef<PlayerData | null>(null);
  // Goes up with every save read, so that answers solved with an older save count as stale.
  const playerRevision = ref(0);
  const saveLoading = ref(false);
  const saveError = ref('');

  function takeBackup(backup: ei.IBackup | null) {
    if (!isFullBackup(backup)) return;
    const data = readPlayerData(backup);
    if (!data) return;
    player.value = data;
    playerRevision.value++;
  }

  const initialState = useInitialStateStore();
  watch(() => initialState.rawBackup, takeBackup, { immediate: true });

  async function loadSave() {
    const playerId = getSavedPlayerID();
    if (!playerId) {
      saveError.value = 'Enter your player ID at the top of the page first.';
      return;
    }
    saveLoading.value = true;
    saveError.value = '';
    try {
      const response = await requestFirstContact(playerId);
      if (!isFullBackup(response.backup ?? null)) throw new Error('it has no artifact data');
      takeBackup(response.backup ?? null);
    } catch (err) {
      saveError.value = `Could not load your save: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      saveLoading.value = false;
    }
  }

  const solved = shallowRef<SolvedVisit | null>(null);

  // What was last staged for each visit in this session: the key of its answer, and whether the earnings set was
  // swapped in. Two answers can have the same ships, for example at different efforts, so the staged launch cannot tell
  // them apart.
  const stagedAnswers = ref<Record<string, { key: string; swap: boolean }>>({});

  return {
    open,
    settingsFor,
    pin,
    update,
    player,
    playerRevision,
    saveLoading,
    saveError,
    loadSave,
    solved,
    stagedAnswers,
  };
});
