import { ei, MissionType } from '../index';

// Marks a whole number; the type checker does not enforce it.
type integer = number;

// The capacity a launch flies at. A 2x mission capacity event doubles every mission launched inside its window,
// whenever it lands.
//   normal    1x.
//   event     2x. A slot's `event` launches together take no more seconds than the window.
//   overhang  2x, at most one per slot: its last launch inside the window, which may fly on past the close.
// Splitting the doubled launches in two makes "launched inside the window" linear for the solver (`solver/SPEC.md`
// section 11).
export type CapacityVariant = 'normal' | 'event' | 'overhang';

export interface LaunchOption {
  id: string;
  ship: MissionType;
  target: string | null;
  targetAfxId: ei.ArtifactSpec.Name; // UNKNOWN when untargeted
  actualFuel: number;
  fuelByEgg: Map<ei.Egg, number>;
  // Seconds the launch is budgeted for: `rawTime`, or the effort level's launch period when that is longer. On a sleep
  // variant, only the waking seconds of that.
  actualTime: number;
  rawTime: number; // the mission's real duration, with research
  // Sleep windows this launch flies through. Set by `sleepVariants` (`sleep.ts`); absent or 0 is a daytime launch.
  nights?: number;
  // Set only by `startVariants` (`sleep.ts`), on a launch that may go up only at T+0 of a plan that starts in the
  // night: the seconds from T+0 it holds its slot. `actualTime` and `nights` then count from the first wake-up.
  atStartSeconds?: number;
  // Set by `capacityVariants` (`capacity.ts`), whose doubled variants carry twice the drops. Absent is `normal`.
  variant?: CapacityVariant;
  cost: number; // gems
  // Everything one ship is expected to drop. Display only.
  supplyVector: Map<string, number>;
  // The drops the recipe uses, which are what the solver plans on.
  yieldVector: Map<string, number>;
  legendaryYieldVector: Map<string, number>;
}

export interface DAGChildRef {
  nodeId: string;
  qty: integer;
}

export interface DAGNode {
  id: string;
  isLeaf: boolean; // not craftable
  children: DAGChildRef[];
  legendaryCraftProbability: number; // per craft; 0 on every node but the targets
}

export type RecipeDAG = Map<string, DAGNode>;

// A cap on what the plan's crafts may cost in golden eggs.
export interface CraftBudget {
  capacity: number; // golden eggs
  unitPrices: ReadonlyMap<string, number>; // per craft, by node id, from `computeCraftUnitPrices`
}

export interface LaunchSolution {
  ship: MissionType;
  actualFuel: number;
  actualFuelByEgg: Map<ei.Egg, number>;
  // `actualTime`, `nights`, `variant` and `atStartSeconds` are the chosen option's, so one mission can have an entry
  // per variant.
  actualTime: number;
  // As the solver budgeted it. The views show `SlotLaunch.nights`, what the calendar's launch really flies through.
  nights?: number;
  variant?: CapacityVariant;
  atStartSeconds?: number;
  target: string;
  targetAfxId: ei.ArtifactSpec.Name;
  numShipsLaunched: integer; // over all three slots
  supplyVector: Map<string, number>;
  legendarySupplyVector: Map<string, number>;
}

// One launch on a slot's timeline, as the solver's verified calendar placed it.
export interface SlotLaunch {
  // Index into `OptimizerSolution.choiceHistory`.
  choice: integer;
  // Seconds from the start of the plan.
  launchAt: number;
  // The sleep windows this ship is in the air for (`nightsFlown` in `optimizer-core.ts`). Absent on a plan made around
  // the clock.
  nights?: number;
}

export interface SlotSummary {
  // When the slot is free again, in seconds from the start of the plan: its last launch's time is up and, on a
  // sleep-aware plan, the player is awake.
  loadSeconds: number;
  rawLoadSeconds: number; // the real flight time of its launches together
  launches: SlotLaunch[]; // in launch order
}

export interface DropRow {
  itemId: string;
  name: string;
  iconUrl: string;
  expected: number;
  relevant: boolean;
}

export interface TargetProbability {
  nodeId: string;
  bestProbability: number;
  craftProbability: number;
  dropProbability: number;
  expectedCrafts: number;
}

export interface OptimizerSolution {
  // These four describe the first target only, and copy `perTarget[0]`.
  bestProbability: number;
  craftProbability: number;
  dropProbability: number;
  expectedCrafts: number;
  fuelUsed: number;
  fuelByEgg: Map<ei.Egg, number>;
  timeUnitsUsed: integer; // `loadSeconds` of the slot that finishes last, so the plan's wall-clock seconds
  runningTimeSeconds: integer; // `rawLoadSeconds` of that slot
  // The settings the plan was solved with, copied here because the live ones can change after a solve.
  // Seconds of sleep a day. Absent on a plan made around the clock, whose launches carry no `nights`.
  sleepSeconds?: number;
  // Seconds the player had been awake at the plan's start, so wake-ups fall at `k * 86400 - wakeOffsetSeconds`. Absent
  // when the plan starts at wake-up, or without `sleepSeconds`.
  wakeOffsetSeconds?: number;
  // Seconds of the 2x capacity event left at the plan's start. Absent without an event, and the launches then carry no
  // `variant`.
  eventWindowSeconds?: number;
  // Eggs a second the fueling pad moved. Absent when fueling took no time.
  fuelingRate?: number;
  slots?: SlotSummary[]; // absent when the plan launches nothing
  choiceHistory: LaunchSolution[];
  expectedDrops: DropRow[];
  supplyByItem: Map<string, number>; // of recipe items: `ownedStock` plus what the plan drops
  ownedStock: Map<string, number>;
  recipeDag: RecipeDAG;
  craftPrimal: Map<string, number>; // crafts of each node, pooled over all targets
  perTarget: TargetProbability[];
  // P(a legendary of every target), the product over `perTarget`.
  jointProbability: number;
}

// A run as the specs state it (`tests/unit/spec-helpers.ts`).
export interface OptimizerConfig {
  desiredArtifactNodeIds: string[];
  includeNotEnoughData: boolean;
  fuelTankCapacity: integer;
  timeBudgetSeconds: number;
}
