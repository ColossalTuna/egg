import { computed, ref, shallowRef } from 'vue';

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

import Spaceship = ei.MissionInfo.Spaceship;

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
import type { EffortLevel } from 'lib/mission-optimizer/effort';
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

// Watches in App.vue persist `config`, `overrides`, `extras` and `missionFilters`.
export const config = ref(loadConfig());
export const configModalOpen = ref(false);

export function setEpicResearchFTLLevel(level: number): void {
  config.value.epicResearchFTLLevel = level;
}

export function setEpicResearchZerogLevel(level: number): void {
  config.value.epicResearchZerogLevel = level;
}

export function setShipLevel(ship: ei.MissionInfo.Spaceship, level: number): void {
  config.value.shipLevels[ship] = level;
}

export function setShipVisibility(ship: ei.MissionInfo.Spaceship, visible: boolean): void {
  config.value.shipVisibility[ship] = visible;
}

export const overrides = ref<OverrideFlags>(loadOverrides());
export const playerOverridesModalOpen = ref(false);

export function setOverrideCraftingLevel(b: boolean): void {
  overrides.value.craftingLevel = b;
}

export function setOverridePreviousCrafts(b: boolean): void {
  overrides.value.previousCrafts = b;
}

export function setOverrideFTL(b: boolean): void {
  overrides.value.epicResearchFTLLevel = b;
}

export function setOverrideZerog(b: boolean): void {
  overrides.value.epicResearchZerogLevel = b;
}

export function setOverrideShipLevel(ship: Spaceship, b: boolean): void {
  overrides.value.shipLevels[ship] = b;
}

export function setOverrideShipVisibility(ship: Spaceship, b: boolean): void {
  overrides.value.shipVisibility[ship] = b;
}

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

export function setOverrideTankLevel(b: boolean): void {
  overrides.value.tankLevel = b;
}

export const extras = ref<ExtrasConfig>(loadExtras());

export function setCraftingLevel(level: number): void {
  extras.value.craftingLevel = level;
}

export function setPreviousCraftCount(count: number): void {
  extras.value.previousCrafts = count;
}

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
    craftingDraft.value = null;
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

function loadConfig(): ShipsConfig {
  const str = getLocalStorage(CONFIG_LOCALSTORAGE_KEY);
  if (!str) {
    return perfectShipsConfig;
  }
  let storedConfig: unknown;
  try {
    storedConfig = JSON.parse(str);
  } catch (err) {
    console.warn(`error parsing config: ${err}`);
    return perfectShipsConfig;
  }
  if (isShipsConfig(storedConfig)) {
    return storedConfig;
  } else if (isOldShipsConfig(storedConfig)) {
    return fixOldShipsConfig(storedConfig);
  } else {
    return perfectShipsConfig;
  }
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

export function openConfigModal(): void {
  configModalOpen.value = true;
}

export function closeConfigModal(): void {
  configModalOpen.value = false;
}

export function openPlayerOverridesModal(): void {
  playerOverridesModalOpen.value = true;
}

export function closePlayerOverridesModal(): void {
  playerOverridesModalOpen.value = false;
}

function loadOverrides(): OverrideFlags {
  const str = getLocalStorage(OVERRIDES_LOCALSTORAGE_KEY);
  if (!str) return newOverrides();
  try {
    const parsed: unknown = JSON.parse(str);
    if (isOverrideFlags(parsed)) {
      return {
        ...parsed,
        tankLevel: parsed.tankLevel ?? false,
      };
    }
  } catch (err) {
    console.warn(`error parsing overrides: ${err}`);
  }
  return newOverrides();
}

export function persistOverrides(): void {
  setLocalStorage(OVERRIDES_LOCALSTORAGE_KEY, JSON.stringify(overrides.value));
}

export function loadExtras(): ExtrasConfig {
  const str = getLocalStorage(EXTRAS_LOCALSTORAGE_KEY);
  if (!str) return newExtras(MAX_TANK_LEVEL);
  try {
    const parsed: unknown = JSON.parse(str);
    if (isExtrasConfig(parsed)) {
      return {
        ...parsed,
        tankLevel: clampTankLevel(parsed.tankLevel ?? MAX_TANK_LEVEL),
      };
    }
  } catch (err) {
    console.warn(`error parsing extras: ${err}`);
  }
  return newExtras(MAX_TANK_LEVEL);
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

export function setFuelFromTankContents(enabled: boolean): void {
  missionFilters.value.fuelFromTankContents = enabled;
}

export function setEffort(level: EffortLevel): void {
  missionFilters.value.effort = level;
}

export function setMaxGoldenEggCostEnabled(enabled: boolean): void {
  // A draft kept while the cap is off would replace the stored cap when it is switched on again.
  if (!enabled) craftingDraft.value = null;
  missionFilters.value.maxGoldenEggCostEnabled = enabled;
}

export const effectiveWaitTimeSeconds = computed<number>(() => parseDurationDays(missionFilters.value.waitTimeDays));

// 'custom' caps what all launches cost together. 'unlimited' sends no budget.
export type GemCostMode = 'custom' | 'unlimited';

// Each budget field's text as typed, or null when the field shows the stored number. While the text does not parse the
// budget is NaN, which blocks the solve instead of reusing the last valid number.
const gemDraft = ref<string | null>(null);
const craftingDraft = ref<string | null>(null);
export const gemCostMode = computed<GemCostMode>(() =>
  missionFilters.value.gemBudgetEnabled ? 'custom' : 'unlimited'
);
export const gemCostInput = computed(() => gemDraft.value ?? formatBudgetValue(missionFilters.value.gemBudget));
export const craftingCostInput = computed(
  () => craftingDraft.value ?? formatBudgetValue(missionFilters.value.maxGoldenEggCost)
);

export function setGemCostMode(mode: GemCostMode): void {
  missionFilters.value.gemBudgetEnabled = mode === 'custom';
}
export function setGemCostInput(raw: string): void {
  const value = parseBudgetInput(raw);
  if (Number.isFinite(value)) missionFilters.value.gemBudget = value;
  gemDraft.value = raw;
}
export function setCraftingCostInput(raw: string): void {
  const value = parseBudgetInput(raw);
  if (Number.isFinite(value)) missionFilters.value.maxGoldenEggCost = value;
  craftingDraft.value = raw;
}
// On blur, only typed text is normalized. With no draft the field shows the stored cap rounded, and writing that back
// would round the cap.
export function normalizeGemCostDraft(): void {
  if (gemDraft.value !== null) setGemCostInput(normalizeBudgetInput(gemDraft.value));
}
export function normalizeCraftingCostDraft(): void {
  if (craftingDraft.value !== null) setCraftingCostInput(normalizeBudgetInput(craftingDraft.value));
}
// With no draft the stored cap applies exactly, although its field shows only three decimals.
export const effectiveGemBudget = computed<number | undefined>(() => {
  if (gemCostMode.value !== 'custom') return undefined;
  return gemDraft.value === null ? missionFilters.value.gemBudget : parseBudgetInput(gemDraft.value);
});
export const effectiveCraftingBudget = computed<number | undefined>(() => {
  if (!missionFilters.value.maxGoldenEggCostEnabled) return undefined;
  return craftingDraft.value === null ? missionFilters.value.maxGoldenEggCost : parseBudgetInput(craftingDraft.value);
});
export const gemCostInvalid = computed(
  () => gemCostMode.value === 'custom' && !Number.isFinite(effectiveGemBudget.value)
);
export const craftingCostInvalid = computed(
  () => missionFilters.value.maxGoldenEggCostEnabled && !Number.isFinite(effectiveCraftingBudget.value)
);
export const costBudgetsValid = computed(() => !gemCostInvalid.value && !craftingCostInvalid.value);

// A non-finite cost is ignored, because `normalizeProblem` throws on such a cap.
export function setMaxGoldenEggCost(cost: number): void {
  if (!Number.isFinite(cost)) return;
  craftingDraft.value = null;
  missionFilters.value.maxGoldenEggCost = Math.max(0, cost);
}

export function setWaitTimeDays(v: string): void {
  missionFilters.value.waitTimeDays = v;
}

export function setScheduleSettings(settings: ScheduleSettings): void {
  missionFilters.value = { ...missionFilters.value, ...normalizeScheduleSettings(settings) };
}

// The sleep and 2x capacity event arguments of the solve. Null while the event's time left is not a duration.
export const effectiveScheduleArgs = computed<ScheduleArgs | null>(() => scheduleArgsOf(missionFilters.value));
export const scheduleInvalid = computed(() => effectiveScheduleArgs.value === null);

export function loadMissionFilters(): MissionFilters {
  const str = getLocalStorage(MISSION_FILTERS_LOCALSTORAGE_KEY);
  if (!str) return newMissionFilters();
  try {
    const parsed: unknown = JSON.parse(str);
    if (isMissionFilters(parsed)) {
      const defaults = newMissionFilters();
      return {
        effort: parsed.effort ?? defaults.effort,
        gemBudgetEnabled: parsed.gemBudgetEnabled ?? defaults.gemBudgetEnabled,
        gemBudget: parsed.gemBudget ?? defaults.gemBudget,
        maxGoldenEggCostEnabled: parsed.maxGoldenEggCostEnabled ?? defaults.maxGoldenEggCostEnabled,
        maxGoldenEggCost: parsed.maxGoldenEggCost ?? defaults.maxGoldenEggCost,
        waitTimeDays: parsed.waitTimeDays ?? defaults.waitTimeDays,
        fuelFromTankContents: parsed.fuelFromTankContents ?? defaults.fuelFromTankContents,
        ...normalizeScheduleSettings(parsed),
      };
    }
  } catch (err) {
    console.warn(`error parsing mission filters: ${err}`);
  }
  return newMissionFilters();
}

export function persistMissionFilters(): void {
  setLocalStorage(MISSION_FILTERS_LOCALSTORAGE_KEY, JSON.stringify(missionFilters.value));
}
