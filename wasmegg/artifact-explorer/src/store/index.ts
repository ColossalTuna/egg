import { computed, reactive, ref, shallowRef } from 'vue';

import {
  ei,
  fixOldShipsConfig,
  fuelTankSizes,
  getArtifactTierPropsFromId,
  getCraftingLevelFromXp,
  getLocalStorage,
  Inventory,
  isOldShipsConfig,
  isShipsConfig,
  parseDurationDays,
  perfectShipsConfig,
  setLocalStorage,
  ShipsConfig,
  spaceshipList,
} from 'lib';

import {
  ExtrasConfig,
  isExtrasConfig,
  isMissionFilters,
  isOverrideFlags,
  MissionFilters,
  newExtras,
  newMissionFilters,
  newOverrides,
  OverrideFlags,
} from './schema';
import { formatBudgetValue, normalizeBudgetInput, parseBudgetInput } from '@/store/budget-input';
import { clampTankLevel } from 'lib/mission-optimizer/fueling';
import { readPlayerData } from 'lib/mission-optimizer/player-data';
import {
  normalizeScheduleSettings,
  scheduleArgsOf,
  type ScheduleArgs,
  type ScheduleSettings,
} from 'lib/mission-optimizer/schedule-settings';
export type { ExtrasConfig, MissionFilters, OverrideFlags } from './schema';

const CONFIG_LOCALSTORAGE_KEY = 'config';
const OVERRIDES_LOCALSTORAGE_KEY = 'overrides';
const EXTRAS_LOCALSTORAGE_KEY = 'extras';
const MISSION_FILTERS_LOCALSTORAGE_KEY = 'mission_filters';
// The player id whose save the manual values were last seeded from.
const SEEDED_EID_LOCALSTORAGE_KEY = 'seeded_eid';

const MAX_TANK_LEVEL = fuelTankSizes.length - 1;

// What `read` makes of the JSON stored under `key`, or the defaults if nothing is stored, if that throws, or if `read`
// rejects it by returning undefined.
function loadStored<T>(key: string, defaults: () => T, read: (stored: unknown) => T | undefined): T {
  const str = getLocalStorage(key);
  if (!str) return defaults();
  try {
    return read(JSON.parse(str)) ?? defaults();
  } catch (err) {
    console.warn(`error parsing ${key}: ${err}`);
    return defaults();
  }
}

// Watches in App.vue persist `config`, `overrides`, `extras` and `missionFilters`.
export const config = ref(
  loadStored(
    CONFIG_LOCALSTORAGE_KEY,
    () => perfectShipsConfig,
    stored => {
      if (isShipsConfig(stored)) return stored;
      return isOldShipsConfig(stored) ? fixOldShipsConfig(stored) : undefined;
    }
  )
);
export const configModalOpen = ref(false);

export const overrides = ref<OverrideFlags>(
  loadStored(OVERRIDES_LOCALSTORAGE_KEY, newOverrides, stored =>
    isOverrideFlags(stored) ? { ...stored, tankLevel: stored.tankLevel ?? false } : undefined
  )
);
export const playerOverridesModalOpen = ref(false);

export function takeControlOfAllShips(): void {
  for (const s of spaceshipList) {
    overrides.value.shipLevels[s] = true;
    overrides.value.shipVisibility[s] = true;
  }
}

export function releaseControlOfAllShips(): void {
  for (const s of spaceshipList) {
    overrides.value.shipLevels[s] = false;
    overrides.value.shipVisibility[s] = false;
  }
}

export const extras = ref<ExtrasConfig>(loadExtras());

export function setTankLevel(level: number): void {
  extras.value.tankLevel = clampTankLevel(level);
}

// Player data loaded from a save. Never persisted.
export const playerShipsConfig = ref<ShipsConfig | null>(null);
export const playerInventory = shallowRef<Inventory | null>(null);
export const playerTotalCraftingXp = ref<number | null>(null);
export const playerTankLevel = ref<number | null>(null);
// The fuel in the virtue tank now, per egg. Null when the save has no readable tank: there is then no per-egg budget.
export const playerTankFuels = shallowRef<Map<ei.Egg, number> | null>(null);
// Spendable golden eggs: lifetime earned less lifetime spent.
export const playerGoldenEggs = ref<number | null>(null);

// Set by ArtifactMissionOptimizer; read by the settings UI.
export const currentOptimizerArtifactIds = ref<string[]>([]);

// The artifact ids the optimizer plans for. Not a ref in Main.vue: opening a `/tank/:ids` link reads the ids and then
// redirects to `/`, which remounts that view.
export const tankTargets = ref<string[]>([]);

export const playerCraftingLevel = computed<number | null>(() => {
  const xp = playerTotalCraftingXp.value;
  if (xp == null) return null;
  return getCraftingLevelFromXp(xp).level;
});

export const playerPreviousCraftsByArtifact = computed<Map<string, number>>(() => {
  const counts = new Map<string, number>();
  const inv = playerInventory.value;
  if (!inv) return counts;
  for (const id of currentOptimizerArtifactIds.value) {
    const props = getArtifactTierPropsFromId(id);
    counts.set(id, inv.getItem({ name: props.afx_id, level: props.afx_level }).crafted);
  }
  return counts;
});

// The first target's count, which seeds the manual value.
export const playerPreviousCrafts = computed<number | null>(() => {
  const id = currentOptimizerArtifactIds.value[0];
  if (id === undefined) return null;
  return playerPreviousCraftsByArtifact.value.get(id) ?? null;
});

export const effectiveCraftingLevel = computed<number>(() => {
  const player = playerCraftingLevel.value;
  if (player == null) return extras.value.craftingLevel;
  return overrides.value.craftingLevel ? extras.value.craftingLevel : player;
});

// Undefined: every target uses its own crafted count from the save.
export const effectivePreviousCraftsOverride = computed<number | undefined>(() => {
  if (!playerInventory.value) return extras.value.previousCrafts;
  return overrides.value.previousCrafts ? extras.value.previousCrafts : undefined;
});

export const effectiveTankLevel = computed<number>(() => {
  const player = playerTankLevel.value;
  return clampTankLevel(player === null || overrides.value.tankLevel ? extras.value.tankLevel : player);
});

// The fuel budget when it is not per egg.
export const effectiveFuelTankCapacity = computed<number>(() => fuelTankSizes[effectiveTankLevel.value]);

export const effectiveConfig = computed<ShipsConfig>(() => {
  const player = playerShipsConfig.value;
  if (!player) return config.value;
  const o = overrides.value;
  const shipLevels = { ...player.shipLevels };
  const shipVisibility = { ...player.shipVisibility };
  for (const s of spaceshipList) {
    if (o.shipLevels[s]) shipLevels[s] = config.value.shipLevels[s];
    if (o.shipVisibility[s]) shipVisibility[s] = config.value.shipVisibility[s];
  }
  return {
    ...player,
    epicResearchFTLLevel: o.epicResearchFTLLevel ? config.value.epicResearchFTLLevel : player.epicResearchFTLLevel,
    epicResearchZerogLevel: o.epicResearchZerogLevel
      ? config.value.epicResearchZerogLevel
      : player.epicResearchZerogLevel,
    shipLevels,
    shipVisibility,
    showNodata: config.value.showNodata,
    targets: config.value.targets,
  };
});

function seedOverrideValuesFromPlayerData(): void {
  const player = playerShipsConfig.value;
  if (player) {
    config.value.epicResearchFTLLevel = player.epicResearchFTLLevel;
    config.value.epicResearchZerogLevel = player.epicResearchZerogLevel;
    config.value.shipLevels = { ...player.shipLevels };
    config.value.shipVisibility = { ...player.shipVisibility };
  }
  if (playerCraftingLevel.value !== null) {
    extras.value.craftingLevel = playerCraftingLevel.value;
  }
  // Per-artifact, so only available while the optimizer is open.
  if (playerPreviousCrafts.value !== null) {
    extras.value.previousCrafts = playerPreviousCrafts.value;
  }
  if (playerTankLevel.value !== null) {
    extras.value.tankLevel = playerTankLevel.value;
  }
}

export function setPlayerData(backup: ei.IBackup): void {
  const data = readPlayerData(backup);
  // Keeping the previous player's data would show it under the new player's id.
  if (!data) {
    clearPlayerData();
    return;
  }

  // `targets` and `showNodata` are not in the backup, so the user's settings stay.
  playerShipsConfig.value = {
    ...data.shipsConfig,
    targets: config.value.targets,
    showNodata: config.value.showNodata,
  };
  playerInventory.value = data.inventory;
  playerTotalCraftingXp.value = data.totalCraftingXp;
  playerTankLevel.value = data.tankLevel;
  playerTankFuels.value = data.tankFuels;
  playerGoldenEggs.value = data.goldenEggs;

  // While the cap is off each load sets it to the balance, so switching it on starts from what the player can spend.
  // Once it is on, a load leaves it alone.
  if (!missionFilters.value.maxGoldenEggCostEnabled) {
    craftingBudget.draft = null;
    missionFilters.value.maxGoldenEggCost = data.goldenEggs;
  }

  const eid = backup.eiUserId;
  if (eid && getLocalStorage(SEEDED_EID_LOCALSTORAGE_KEY) !== eid) {
    seedOverrideValuesFromPlayerData();
    setLocalStorage(SEEDED_EID_LOCALSTORAGE_KEY, eid);
  }
}

export function clearPlayerData(): void {
  playerShipsConfig.value = null;
  playerInventory.value = null;
  playerTotalCraftingXp.value = null;
  playerTankLevel.value = null;
  playerTankFuels.value = null;
  playerGoldenEggs.value = null;
}

export function persistConfig() {
  setLocalStorage(CONFIG_LOCALSTORAGE_KEY, JSON.stringify(config.value));
}

export function configWithCustomShipLevel(ship: ei.MissionInfo.Spaceship, level: number): ShipsConfig {
  const shipLevels = { ...config.value.shipLevels };
  shipLevels[ship] = level;
  return {
    ...config.value,
    shipLevels,
  };
}

export function persistOverrides(): void {
  setLocalStorage(OVERRIDES_LOCALSTORAGE_KEY, JSON.stringify(overrides.value));
}

export function loadExtras(): ExtrasConfig {
  return loadStored(
    EXTRAS_LOCALSTORAGE_KEY,
    () => newExtras(MAX_TANK_LEVEL),
    stored =>
      isExtrasConfig(stored) ? { ...stored, tankLevel: clampTankLevel(stored.tankLevel ?? MAX_TANK_LEVEL) } : undefined
  );
}

export function persistExtras(): void {
  setLocalStorage(EXTRAS_LOCALSTORAGE_KEY, JSON.stringify(extras.value));
}

export const missionFilters = ref<MissionFilters>(loadMissionFilters());

// The per-egg fuel budget, or null to budget against the tank's capacity. It needs the setting and a save with a
// readable tank, so a stored setting has no effect until a save is loaded. The Map is posted to the worker and has to
// be a plain one for structured clone, which is why `playerTankFuels` is a shallowRef.
export const effectiveFuelByEggCapacity = computed<Map<ei.Egg, number> | null>(() => {
  if (!missionFilters.value.fuelFromTankContents) return null;
  return playerTankFuels.value;
});

export function setMaxGoldenEggCostEnabled(enabled: boolean): void {
  // A draft kept while the cap is off would replace the stored cap when it is switched on again.
  if (!enabled) craftingBudget.draft = null;
  missionFilters.value.maxGoldenEggCostEnabled = enabled;
}

export const effectiveWaitTimeSeconds = computed<number>(() => parseDurationDays(missionFilters.value.waitTimeDays));

// A budget of the sidebar, stored in `missionFilters` as a switch and an amount.
function budgetField(
  enabledKey: 'gemBudgetEnabled' | 'maxGoldenEggCostEnabled',
  amountKey: 'gemBudget' | 'maxGoldenEggCost'
) {
  // The field's text as typed, or null when the field shows the stored amount.
  const draft = ref<string | null>(null);
  const input = computed({
    get: () => draft.value ?? formatBudgetValue(missionFilters.value[amountKey]),
    set: raw => {
      const value = parseBudgetInput(raw);
      if (Number.isFinite(value)) missionFilters.value[amountKey] = value;
      draft.value = raw;
    },
  });
  // What the solve gets: undefined while the budget is off. While the text does not parse it is NaN, which blocks the
  // solve instead of reusing the last valid number. With no draft the stored amount applies exactly, although the
  // field shows only three decimals.
  const effective = computed(() => {
    if (!missionFilters.value[enabledKey]) return undefined;
    return draft.value === null ? missionFilters.value[amountKey] : parseBudgetInput(draft.value);
  });
  const invalid = computed(() => missionFilters.value[enabledKey] && !Number.isFinite(effective.value));
  // On blur, only typed text is normalized. Writing back the stored amount as shown would round it.
  function normalize(): void {
    if (draft.value !== null) input.value = normalizeBudgetInput(draft.value);
  }
  return reactive({ draft, input, effective, invalid, normalize });
}

// Caps what all launches cost together.
export const gemBudget = budgetField('gemBudgetEnabled', 'gemBudget');
export const craftingBudget = budgetField('maxGoldenEggCostEnabled', 'maxGoldenEggCost');
export const costBudgetsValid = computed(() => !gemBudget.invalid && !craftingBudget.invalid);

export function setScheduleSettings(settings: ScheduleSettings): void {
  missionFilters.value = { ...missionFilters.value, ...normalizeScheduleSettings(settings) };
}

// The sleep and 2x capacity event arguments of the solve. Null while the event's time left is not a duration.
export const effectiveScheduleArgs = computed<ScheduleArgs | null>(() => scheduleArgsOf(missionFilters.value));
export const scheduleInvalid = computed(() => effectiveScheduleArgs.value === null);

export function loadMissionFilters(): MissionFilters {
  return loadStored(MISSION_FILTERS_LOCALSTORAGE_KEY, newMissionFilters, stored => {
    if (!isMissionFilters(stored)) return undefined;
    const defaults = newMissionFilters();
    return {
      effort: stored.effort ?? defaults.effort,
      gemBudgetEnabled: stored.gemBudgetEnabled ?? defaults.gemBudgetEnabled,
      gemBudget: stored.gemBudget ?? defaults.gemBudget,
      maxGoldenEggCostEnabled: stored.maxGoldenEggCostEnabled ?? defaults.maxGoldenEggCostEnabled,
      maxGoldenEggCost: stored.maxGoldenEggCost ?? defaults.maxGoldenEggCost,
      waitTimeDays: stored.waitTimeDays ?? defaults.waitTimeDays,
      fuelFromTankContents: stored.fuelFromTankContents ?? defaults.fuelFromTankContents,
      ...normalizeScheduleSettings(stored),
    };
  });
}

export function persistMissionFilters(): void {
  setLocalStorage(MISSION_FILTERS_LOCALSTORAGE_KEY, JSON.stringify(missionFilters.value));
}
