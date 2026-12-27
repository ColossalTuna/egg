// The arena's calendar verifier: which calendars it accepts, and what it reports about the others.

import { describe, expect, it } from 'vitest';
import { calendarFaults, type CalendarDay } from './calendar';

const H = 3600;
const S = 8 * H;
const W = 16 * H;
const D = 24 * H;

// A daytime 10-hour ship, a 6-hour one, and a short ship's bedtime variant (no waking time, one night).
const menu = [
  { id: 'long', actualTime: 10 * H, nights: 0 },
  { id: 'short', actualTime: 6 * H },
  { id: 'short~night1', actualTime: 0, nights: 1 },
];

const day: CalendarDay = { sleepSeconds: S, horizonSeconds: 2 * D, slots: 2 };

const launch = (option: number, launchAt: number, extra: Record<string, unknown> = {}) => ({
  option,
  optionId: menu[option].id,
  launchAt,
  ...extra,
});

// Slot 0 flies long, short, a bedtime launch, then long on day 1. Slot 1 flies one short ship.
const valid = () => [[launch(0, 0), launch(1, 10 * H), launch(2, W), launch(0, D)], [launch(1, 3 * H)]];
const validAllocation = [2, 2, 1];

describe('calendarFaults', () => {
  it('accepts a calendar that keeps the rules and matches the allocation', () => {
    expect(calendarFaults(valid(), menu, validAllocation, day)).toEqual([]);
  });

  it('rejects a launch while the player sleeps', () => {
    const cal = valid();
    cal[1][0].launchAt = W + 60;
    expect(calendarFaults(cal, menu, validAllocation, day).join('\n')).toMatch(/asleep/);
  });

  it('rejects a launch before its slot is free, counting the night the previous one flew through', () => {
    const cal = valid();
    // The bedtime launch holds the slot until wake-up on day 1.
    cal[0][3].launchAt = D - 1;
    expect(calendarFaults(cal, menu, validAllocation, day).join('\n')).toMatch(/before the slot is free/);
    const overlap = valid();
    overlap[0][1].launchAt = 10 * H - 1;
    expect(calendarFaults(overlap, menu, validAllocation, day).join('\n')).toMatch(/before the slot is free/);
  });

  it('rejects a slot still busy past the horizon', () => {
    const cal = valid();
    cal[1][0].launchAt = D + W - H;
    // Slot 0 ends at 34h, inside a 40-hour horizon. Slot 1's short ship, launched at 39h, lands at 45h.
    expect(calendarFaults(cal, menu, validAllocation, { ...day, horizonSeconds: D + W })).toEqual([
      `slot 1 is busy until ${D + W + 5 * H}s, past the ${D + W}s horizon`,
    ]);
  });

  it('rejects a calendar whose launches do not match the allocation', () => {
    expect(calendarFaults(valid(), menu, [2, 1, 1], day)).toEqual([
      'option 1 (short) is allocated 1 but flown 2 time(s)',
    ]);
    expect(calendarFaults(valid(), menu, [2, 2, 2], day)).toEqual([
      'option 2 (short~night1) is allocated 2 but flown 1 time(s)',
    ]);
  });

  it('times each launch from the menu, not from the candidate’s own figures', () => {
    const cal = valid();
    // The long ship is claimed to take no time, and the short one starts at once.
    cal[0][0] = launch(0, 0, { wakingSeconds: 0, nights: 0 });
    cal[0][1].launchAt = 0;
    expect(calendarFaults(cal, menu, validAllocation, day).join('\n')).toMatch(/before the slot is free/);
  });

  it('rejects a launch naming an option off the menu or under the wrong id', () => {
    const cal = valid();
    cal[1][0] = { option: 7, optionId: 'short', launchAt: 0 };
    expect(calendarFaults(cal, menu, validAllocation, day).join('\n')).toMatch(/not on the menu/);
    const misnamed = valid();
    misnamed[1][0] = { option: 1, optionId: 'long', launchAt: 0 };
    expect(calendarFaults(misnamed, menu, validAllocation, day).join('\n')).toMatch(/its id is short/);
  });

  it('rejects a calendar of the wrong shape', () => {
    expect(calendarFaults(undefined, menu, validAllocation, day)).toEqual(['calendar is not an array']);
    expect(calendarFaults([[]], menu, [0, 0, 0], day)).toEqual(['calendar has 1 slot(s), the problem has 2']);
  });
});

// The 2x window is wall-clock time from the plan's start, nights included, and only a launch's start time counts.
describe('calendarFaults with a sleep window and a 2x window', () => {
  const doubledMenu = [
    { id: 'long', actualTime: 10 * H, nights: 0, variant: 'normal' },
    { id: 'long::event', actualTime: 10 * H, nights: 0, variant: 'event' },
    { id: 'night::overhang', actualTime: 0, nights: 1, variant: 'overhang' },
  ];
  const both: CalendarDay = { sleepSeconds: S, horizonSeconds: 2 * D, slots: 1, eventWindowSeconds: 30 * H };
  const at = (option: number, launchAt: number) => ({ option, optionId: doubledMenu[option].id, launchAt });

  it('accepts doubled launches on day 1 that start inside the window, and normal ones after it', () => {
    // Doubled at the start, at bedtime, and 6 hours into day 1, which is exactly the window's end.
    const cal = [[at(1, 0), at(2, W), at(1, D + 6 * H)]];
    expect(calendarFaults(cal, doubledMenu, [0, 2, 1], both)).toEqual([]);
    expect(calendarFaults([[at(1, 0), at(0, D + 6 * H + 1)]], doubledMenu, [1, 1, 0], both)).toEqual([]);
  });

  it('rejects a doubled launch past the window, whose length includes the night', () => {
    const cal = [[at(1, 0), at(1, D + 6 * H + 1)]];
    expect(calendarFaults(cal, doubledMenu, [0, 2, 0], both).join('\n')).toMatch(/past the 2x window/);
  });

  it('rejects a 1x launch inside the window that the menu could have doubled, by its place in the slot', () => {
    const menu = [
      { id: 'short', actualTime: 2 * H, variant: 'normal' },
      { id: 'short::event', actualTime: 2 * H, variant: 'event' },
      { id: 'short::overhang', actualTime: 2 * H, variant: 'overhang' },
      { id: 'bare', actualTime: 2 * H, variant: 'normal' },
    ];
    const window: CalendarDay = { sleepSeconds: 0, horizonSeconds: 20 * H, slots: 1, eventWindowSeconds: 3 * H };
    const go = (option: number, launchAt: number) => ({ option, optionId: menu[option].id, launchAt });
    // An event launch at 0h, the overhang at 2h, and a 1x launch after the window.
    expect(calendarFaults([[go(1, 0), go(2, 2 * H), go(0, 4 * H)]], menu, [1, 1, 1, 0], window)).toEqual([]);
    // 1x at 0h with a doubled launch after it inside the window: it could have been an event launch.
    expect(calendarFaults([[go(0, 0), go(2, 2 * H)]], menu, [1, 0, 1, 0], window).join('\n')).toMatch(
      /1x inside the 2x window, as short::event could/
    );
    // 1x as the last launch inside: it could have been the overhang.
    expect(calendarFaults([[go(1, 0), go(0, 2 * H)]], menu, [1, 1, 0, 0], window).join('\n')).toMatch(
      /as short::overhang could/
    );
    // An option without doubled copies may fly 1x anywhere, and so may any launch at the very end of the window.
    expect(calendarFaults([[go(3, 0), go(1, 2 * H)]], menu, [0, 1, 0, 1], window)).toEqual([]);
    expect(calendarFaults([[go(0, 3 * H)]], menu, [1, 0, 0, 0], window)).toEqual([]);
  });

  it('takes bedtime as the last doubled launch when the window closes in the night', () => {
    const closingAsleep = { ...both, eventWindowSeconds: 20 * H };
    expect(calendarFaults([[at(1, 0), at(2, W)]], doubledMenu, [0, 1, 1], closingAsleep)).toEqual([]);
    expect(calendarFaults([[at(2, W), at(1, D)]], doubledMenu, [0, 1, 1], closingAsleep).join('\n')).toMatch(
      /past the 2x window/
    );
  });
});

// The day counts from the player's wake-up, which is before the plan's start.
describe('calendarFaults with a wake offset', () => {
  // Twelve hours awake at the plan's start: bedtime is 4 hours in, and the next wake-up 12 hours in.
  const awake: CalendarDay = { ...day, slots: 1, wakeOffsetSeconds: 12 * H };

  it('accepts launches in what is left of the first waking day, and from the next wake-up', () => {
    // A bedtime launch 4 hours in, a 10-hour ship at the next wake-up 12 hours in, and a 6-hour one after it.
    const cal = [[launch(2, 4 * H), launch(0, 12 * H), launch(1, 22 * H)]];
    expect(calendarFaults(cal, menu, [1, 1, 1], awake)).toEqual([]);
    // A 10-hour ship at the start lands in the night, which sleep does not forbid.
    expect(calendarFaults([[launch(0, 0)]], menu, [1, 0, 0], awake)).toEqual([]);
  });

  it('rejects a launch in the shifted night', () => {
    // Five hours in is 17 hours after waking, so asleep. Without the offset it is daytime.
    expect(calendarFaults([[launch(1, 5 * H)]], menu, [0, 1, 0], awake).join('\n')).toMatch(/asleep/);
    expect(calendarFaults([[launch(1, 5 * H)]], menu, [0, 1, 0], { ...day, slots: 1 })).toEqual([]);
    // Eleven hours in is still asleep, and twelve is the wake-up.
    expect(calendarFaults([[launch(1, 11 * H)]], menu, [0, 1, 0], awake).join('\n')).toMatch(/asleep/);
    expect(calendarFaults([[launch(1, 12 * H)]], menu, [0, 1, 0], awake)).toEqual([]);
  });

  it('rejects a launch before the plan starts', () => {
    expect(calendarFaults([[launch(1, -60)]], menu, [0, 1, 0], awake).join('\n')).toMatch(/before the slot is free/);
  });

  it('changes nothing at an offset of 0', () => {
    expect(calendarFaults(valid(), menu, validAllocation, { ...day, wakeOffsetSeconds: 0 })).toEqual([]);
  });
});

// The player is up to launch at T+0, then asleep until the next wake-up.
describe('calendarFaults with the plan starting in the night', () => {
  // Twenty hours awake: four hours of night left, the first wake-up at 4 hours, bedtime at 20.
  const night: CalendarDay = { ...day, slots: 1, wakeOffsetSeconds: 20 * H };
  const startMenu = [...menu, { id: 'long~start', actualTime: 6 * H, nights: 0, atStartSeconds: 10 * H }];
  const go = (option: number, launchAt: number) => ({ option, optionId: startMenu[option].id, launchAt });

  it('admits a launch at T+0, and the next one from the wake-up after its landing', () => {
    expect(calendarFaults([[go(3, 0), go(1, 10 * H)]], startMenu, [0, 1, 0, 1], night)).toEqual([]);
    // Any launch may go up at T+0. The first wake-up is 4 hours in.
    expect(calendarFaults([[go(1, 0), go(0, 6 * H)]], startMenu, [1, 1, 0, 0], night)).toEqual([]);
    expect(calendarFaults([[go(0, 4 * H)]], startMenu, [1, 0, 0, 0], night)).toEqual([]);
  });

  it('admits nothing else in that night, and a T+0 launch at no other time', () => {
    expect(calendarFaults([[go(1, 60)]], startMenu, [0, 1, 0, 0], night).join('\n')).toMatch(/asleep/);
    expect(calendarFaults([[go(1, 3 * H)]], startMenu, [0, 1, 0, 0], night).join('\n')).toMatch(/asleep/);
    expect(calendarFaults([[go(3, 4 * H)]], startMenu, [0, 0, 0, 1], night).join('\n')).toMatch(/T\+0 launch/);
    expect(calendarFaults([[go(3, 0), go(1, 9 * H)]], startMenu, [0, 1, 0, 1], night).join('\n')).toMatch(
      /before the slot is free/
    );
  });

  it('admits no T+0 launch in a plan that starts awake', () => {
    expect(
      calendarFaults([[go(3, 0)]], startMenu, [0, 0, 0, 1], { ...night, wakeOffsetSeconds: 12 * H }).join('\n')
    ).toMatch(/T\+0 launch/);
  });
});

describe('calendarFaults with the fueling pad', () => {
  // On a pad moving 1 egg a second, `big` takes ten minutes to fuel and `small` five.
  const M = 60;
  const fuelMenu = [
    { id: 'big', actualTime: 4 * H, actualFuel: 600 },
    { id: 'small', actualTime: 4 * H, actualFuel: 300 },
    { id: 'small~start', actualTime: 0, nights: 0, atStartSeconds: 4 * H, actualFuel: 300 },
  ];
  const at = (option: number, launchAt: number) => ({ option, optionId: fuelMenu[option].id, launchAt });
  const padDay: CalendarDay = { sleepSeconds: 0, horizonSeconds: D, slots: 3, fuelingRate: 1 };
  const faults = (cal: ReturnType<typeof at>[][], d: CalendarDay = padDay) =>
    calendarFaults(
      cal,
      fuelMenu,
      fuelMenu.map((_, i) => cal.flat().filter(l => l.option === i).length),
      d
    );

  it('rejects launches in any slots that one pad could not have fueled from T+0', () => {
    // Three launches at T+0.
    expect(faults([[at(0, 0)], [at(1, 0)], [at(1, 0)]]).join('\n')).toMatch(/fueling pad/);
    // The same ships back to back on the pad.
    expect(faults([[at(0, 10 * M)], [at(1, 15 * M)], [at(1, 20 * M)]])).toEqual([]);
    expect(faults([[at(0, 10 * M - 1)], [at(1, 15 * M)], [at(1, 20 * M)]]).join('\n')).toMatch(/fueling pad/);
    // After a first launch in each slot, `small` goes up as its slot frees, and `big` ten minutes after it.
    expect(faults([[at(1, 5 * M), at(1, 5 * M + 4 * H)], [at(0, 15 * M), at(0, 5 * M + 4 * H + 10 * M)], []])).toEqual(
      []
    );
    expect(
      faults([[at(1, 5 * M), at(1, 5 * M + 4 * H)], [at(0, 15 * M), at(0, 5 * M + 4 * H)], []]).join('\n')
    ).toMatch(/fueling pad/);
  });

  it('fuels the next ship as soon as the pad is free, even while its slot still flies', () => {
    // Slot 0's second ship is fueled while the first one flies, so it goes up as soon as the slot frees.
    expect(faults([[at(1, 5 * M), at(1, 5 * M + 4 * H)], [at(0, 15 * M)], []])).toEqual([]);
  });

  it('rejects two launches at one instant that both need fueling', () => {
    expect(faults([[at(1, 10 * M)], [at(0, 10 * M)], []]).join('\n')).toMatch(/fueling pad/);
  });

  it('applies no pad rule without a rate', () => {
    const cal = [[at(0, 0)], [at(1, 0)], [at(1, 0)]];
    expect(faults(cal, { ...padDay, fuelingRate: undefined })).toEqual([]);
  });

  it('admits only the start chain in the night the plan starts in', () => {
    // The night lasts until T+4h.
    const night: CalendarDay = {
      sleepSeconds: S,
      horizonSeconds: 2 * D,
      slots: 3,
      wakeOffsetSeconds: 20 * H,
      fuelingRate: 1,
    };
    // Two T+0 launches at T+5m and T+10m, then another launch at T+20m, back to back on the pad.
    expect(faults([[at(2, 5 * M)], [at(2, 10 * M)], [at(0, 20 * M)]], night)).toEqual([]);
    // The pad is idle for a minute before the third, which ends the chain.
    expect(faults([[at(2, 5 * M)], [at(2, 10 * M)], [at(0, 21 * M)]], night).join('\n')).toMatch(/asleep/);
    // A T+0 launch outside the chain.
    expect(faults([[at(0, 10 * M)], [at(2, 26 * M)], []], night).join('\n')).toMatch(/T\+0 launch/);
    // Without a pad the chain is the launches at T+0.
    expect(faults([[at(2, 0)], [at(2, 0)], [at(0, 0)]], { ...night, fuelingRate: undefined })).toEqual([]);
    expect(faults([[at(2, 0)], [at(2, 0)], [at(0, 60)]], { ...night, fuelingRate: undefined }).join('\n')).toMatch(
      /asleep/
    );
  });

  it('admits a start chain that runs past bedtime, and nothing after it', () => {
    // The plan starts at bedtime. A launch one minute off the chain is asleep.
    const bedtime: CalendarDay = {
      sleepSeconds: S,
      horizonSeconds: 2 * D,
      slots: 3,
      wakeOffsetSeconds: W,
      fuelingRate: 1,
    };
    expect(faults([[at(0, 10 * M)], [at(1, 15 * M)], []], bedtime)).toEqual([]);
    expect(faults([[at(0, 10 * M)], [at(1, 16 * M)], []], bedtime).join('\n')).toMatch(/asleep/);
    // The pad fuels one ship in the night, which goes up at the wake-up.
    expect(faults([[at(0, 10 * M), at(1, S)], [at(1, 15 * M), at(0, S + 10 * M)], []], bedtime)).toEqual([]);
  });
});
