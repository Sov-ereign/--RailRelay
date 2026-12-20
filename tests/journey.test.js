import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTimeline, dateItinerary, repairItinerary,
  formatMinutes,
  getHighestRiskConnection,
  getJourneyRisks,
  getRisk,
  levelClass,
  minutesOfDay,
  sampleJourney,
} from '../ui/domain/journey.js';

describe('time and formatting helpers', () => {
  it('parses valid HH:MM times and falls back safely on invalid values', () => {
    assert.equal(minutesOfDay('00:00'), 0);
    assert.equal(minutesOfDay('14:12'), 852);
    assert.equal(minutesOfDay('23:59'), 1439);
    assert.equal(minutesOfDay('9:05'), 545);
    assert.equal(minutesOfDay('invalid'), 0);
    assert.equal(minutesOfDay('25:99'), 0);
    assert.equal(minutesOfDay(null), 0);
    assert.equal(minutesOfDay(undefined, -1), -1);
  });

  it('formats minutes as HH:MM and wraps cleanly across midnight', () => {
    assert.equal(formatMinutes(0), '00:00');
    assert.equal(formatMinutes(963), '16:03');
    assert.equal(formatMinutes(1455), '00:15');
    assert.equal(formatMinutes(-15), '23:45');
    assert.equal(formatMinutes(Number.NaN), '00:00');
  });

  it('maps risk level strings to CSS classes', () => {
    assert.equal(levelClass('LOW'), 'low');
    assert.equal(levelClass('MODERATE'), 'moderate');
    assert.equal(levelClass('HIGH RISK'), 'high-risk');
    assert.equal(levelClass('MISSED'), 'missed');
  });
});

describe('getRisk connection calculation and classification', () => {
  it('returns final-leg LOW status when there is no onward connection', () => {
    const singleLeg = {
      buffer: 8,
      legs: [{ id: 1, from: 'A', to: 'B', departure: '10:00', arrival: '12:00', delay: 15 }],
    };
    const res = getRisk(singleLeg, 0);
    assert.equal(res.level, 'LOW');
    assert.equal(res.slack, null);
    assert.equal(res.margin, null);
    assert.equal(res.transferWindow, null);

    const lastLegRes = getRisk(sampleJourney, 1);
    assert.equal(lastLegRes.level, 'LOW');
    assert.equal(lastLegRes.slack, null);
  });

  it('evaluates sampleJourney as HIGH RISK with clear window, buffer, and margin', () => {
    const res = getRisk(sampleJourney, 0);
    assert.equal(res.level, 'HIGH RISK');
    assert.equal(res.scheduledGap, 12);
    assert.equal(res.transferWindow, 4);
    assert.equal(res.requiredBuffer, 8);
    assert.equal(res.margin, -4);
    assert.equal(res.slack, -4);
  });

  it('classifies MISSED when transferWindow is 0 or negative without awkward 0-min text', () => {
    const exactZero = {
      ...sampleJourney,
      legs: [
        { ...sampleJourney.legs[0], delay: 12 },
        sampleJourney.legs[1],
      ],
    };
    const zeroRes = getRisk(exactZero, 0);
    assert.equal(zeroRes.level, 'MISSED');
    assert.equal(zeroRes.transferWindow, 0);
    assert.equal(zeroRes.margin, -8);
    assert.match(zeroRes.text, /0 min transfer window/);

    const negative = {
      ...sampleJourney,
      legs: [
        { ...sampleJourney.legs[0], delay: 18 },
        sampleJourney.legs[1],
      ],
    };
    const negRes = getRisk(negative, 0);
    assert.equal(negRes.level, 'MISSED');
    assert.equal(negRes.transferWindow, -6);
    assert.match(negRes.text, /6 minutes after/);
  });

  it('classifies HIGH RISK when margin is non-negative but below reserve', () => {
    // buffer = 8 => reserve = 3; gap = 12, delay = 2 => transferWindow = 10, margin = 2 (< 3)
    const tight = {
      buffer: 8,
      legs: [
        { ...sampleJourney.legs[0], delay: 2 },
        sampleJourney.legs[1],
      ],
    };
    const res = getRisk(tight, 0);
    assert.equal(res.level, 'HIGH RISK');
    assert.equal(res.transferWindow, 10);
    assert.equal(res.margin, 2);
  });

  it('classifies MODERATE and LOW cleanly based on buffer margin', () => {
    // buffer = 8 => reserve = 3, moderateMargin = 8
    const onTime = {
      buffer: 8,
      legs: [
        { ...sampleJourney.legs[0], delay: 0 },
        sampleJourney.legs[1],
      ],
    };
    const modRes = getRisk(onTime, 0);
    assert.equal(modRes.level, 'MODERATE');
    assert.equal(modRes.transferWindow, 12);
    assert.equal(modRes.margin, 4);

    const comfortable = {
      buffer: 8,
      legs: [
        { id: 1, from: 'A', to: 'B', departure: '14:00', arrival: '16:00', delay: 0 },
        { id: 2, from: 'B', to: 'C', departure: '16:20', arrival: '17:00', delay: 0 },
      ],
    };
    const lowRes = getRisk(comfortable, 0);
    assert.equal(lowRes.level, 'LOW');
    assert.equal(lowRes.transferWindow, 20);
    assert.equal(lowRes.margin, 12);
  });

  it('does not assume an onward train delay will wait for passengers', () => {
    const onwardDelayed = {
      buffer: 8,
      legs: [
        { id: 1, from: 'A', to: 'B', departure: '14:00', arrival: '16:00', delay: 15 },
        { id: 2, from: 'B', to: 'C', departure: '16:10', arrival: '17:30', delay: 45 },
      ],
    };
    const res = getRisk(onwardDelayed, 0);
    assert.equal(res.level, 'MISSED');
    assert.equal(res.transferWindow, -5);
  });

  it('never silently returns LOW when arrival or departure times are invalid', () => {
    const badTime = {
      buffer: 8,
      legs: [
        { id: 1, from: 'A', to: 'B', departure: '14:00', arrival: 'bad-time', delay: 0 },
        { id: 2, from: 'B', to: 'C', departure: '16:30', arrival: '17:30', delay: 0 },
      ],
    };
    const res = getRisk(badTime, 0);
    assert.notEqual(res.level, 'LOW');
    assert.equal(res.level, 'HIGH RISK');
    assert.equal(res.transferWindow, null);
    assert.equal(res.margin, null);
  });

  it('sanitizes invalid or negative numeric delay and buffer values', () => {
    const messy = {
      buffer: 'not-a-number',
      legs: [
        { id: 1, from: 'A', to: 'B', departure: '14:00', arrival: '16:00', delay: -10 },
        { id: 2, from: 'B', to: 'C', departure: '16:20', arrival: '17:00', delay: 'oops' },
      ],
    };
    const res = getRisk(messy, 0);
    assert.equal(res.requiredBuffer, 8);
    assert.equal(res.arrivingDelay, 0);
    assert.equal(res.transferWindow, 20);
    assert.equal(res.margin, 12);
    assert.equal(res.level, 'LOW');

    const negativeBuffer = {
      buffer: -5,
      legs: [
        { id: 1, from: 'A', to: 'B', departure: '14:00', arrival: '16:00', delay: 0 },
        { id: 2, from: 'B', to: 'C', departure: '16:10', arrival: '17:00', delay: 0 },
      ],
    };
    const negBufRes = getRisk(negativeBuffer, 0);
    assert.equal(negBufRes.requiredBuffer, 0);
    assert.equal(negBufRes.margin, 10);
    assert.equal(negBufRes.level, 'LOW');
  });

  it('handles overnight rollover and multi-day date/day-offset fields', () => {
    const midnightCross = {
      buffer: 8,
      legs: [
        { id: 1, from: 'A', to: 'B', departure: '21:00', arrival: '23:50', delay: 5 },
        { id: 2, from: 'B', to: 'C', departure: '00:15', arrival: '02:00', delay: 0 },
      ],
    };
    const midRes = getRisk(midnightCross, 0);
    assert.equal(midRes.scheduledGap, 25);
    assert.equal(midRes.transferWindow, 20);
    assert.equal(midRes.level, 'LOW');

    const multiDayDates = {
      buffer: 10,
      legs: [
        {
          id: 1,
          from: 'NDLS',
          to: 'KOTA',
          departure: '22:00',
          arrival: '02:00',
          delay: 15,
          travelDate: '2026-12-17',
        },
        {
          id: 2,
          from: 'KOTA',
          to: 'MMCT',
          departure: '02:30',
          arrival: '11:00',
          delay: 0,
          travelDate: '2026-12-18',
        },
      ],
    };
    const dateRes = getRisk(multiDayDates, 0);
    assert.equal(dateRes.scheduledGap, 30);
    assert.equal(dateRes.transferWindow, 15);
    assert.equal(dateRes.margin, 5);
    assert.equal(dateRes.level, 'MODERATE');

    const explicitDays = {
      buffer: 10,
      legs: [
        { id: 1, from: 'A', to: 'B', departure: '10:00', arrival: '18:00', delay: 0, dayFrom: 0, dayTo: 0 },
        { id: 2, from: 'B', to: 'C', departure: '20:00', arrival: '23:00', delay: 0, dayFrom: 1, dayTo: 1 },
      ],
    };
    const dayRes = getRisk(explicitDays, 0);
    assert.equal(dayRes.scheduledGap, 1560);
    assert.equal(dayRes.level, 'LOW');

    const scheduledDayJourney = {
      buffer: 10,
      legs: [
        { id: 1, from: 'A', to: 'B', departure: '14:00', arrival: '23:45', delay: 10, scheduledDay: 0 },
        { id: 2, from: 'B', to: 'C', departure: '00:15', arrival: '03:00', delay: 0, scheduledDay: 1 },
      ],
    };
    const schedRes = getRisk(scheduledDayJourney, 0);
    assert.equal(schedRes.scheduledGap, 30);
    assert.equal(schedRes.transferWindow, 20);
    assert.equal(schedRes.level, 'LOW');

    const scheduledDayMidnightJourney = {
      buffer: 10,
      legs: [
        { id: 1, from: 'A', to: 'B', departure: '22:00', arrival: '02:00', delay: 0, scheduledDay: 0 },
        { id: 2, from: 'B', to: 'C', departure: '03:00', arrival: '06:00', delay: 0, scheduledDay: 1 },
      ],
    };
    const schedMidRes = getRisk(scheduledDayMidnightJourney, 0);
    assert.equal(schedMidRes.scheduledGap, 60);
    assert.equal(schedMidRes.transferWindow, 60);
    assert.equal(schedMidRes.level, 'LOW');
  });
});

describe('multi-leg risk evaluation', () => {
  it('evaluates all connections and identifies the highest-risk connection', () => {
    const threeLegs = {
      buffer: 8,
      legs: [
        { id: 1, from: 'A', to: 'B', train: 'T1', departure: '08:00', arrival: '10:00', delay: 0 },
        { id: 2, from: 'B', to: 'C', train: 'T2', departure: '10:45', arrival: '12:00', delay: 15 },
        { id: 3, from: 'C', to: 'D', train: 'T3', departure: '12:12', arrival: '14:00', delay: 0 },
      ],
    };

    const all = getJourneyRisks(threeLegs);
    assert.equal(all.length, 2);
    assert.equal(all[0].level, 'LOW');
    assert.equal(all[0].index, 0);
    assert.equal(all[1].level, 'MISSED');
    assert.equal(all[1].index, 1);

    const worst = getHighestRiskConnection(threeLegs);
    assert.equal(worst.level, 'MISSED');
    assert.equal(worst.worstIndex, 1);
    assert.equal(worst.connectionCount, 2);
    assert.equal(worst.station, 'C');
  });

  it('breaks ties among equal risk levels by smaller margin', () => {
    const tied = {
      buffer: 10,
      legs: [
        { id: 1, from: 'A', to: 'B', train: 'T1', departure: '08:00', arrival: '09:00', delay: 0 },
        { id: 2, from: 'B', to: 'C', train: 'T2', departure: '09:12', arrival: '11:00', delay: 0 },
        { id: 3, from: 'C', to: 'D', train: 'T3', departure: '11:05', arrival: '12:00', delay: 0 },
      ],
    };
    const worst = getHighestRiskConnection(tied);
    assert.equal(worst.level, 'HIGH RISK');
    assert.equal(worst.worstIndex, 1);
    assert.equal(worst.margin, -5);
  });
});

describe('buildTimeline', () => {
  it('returns an empty list for empty or missing journeys', () => {
    assert.deepEqual(buildTimeline(null), []);
    assert.deepEqual(buildTimeline({ legs: [] }), []);
  });

  it('builds chronological timeline items for sampleJourney with expected delayed arrival', () => {
    const timeline = buildTimeline(sampleJourney);
    assert.equal(timeline.length, 5);
    assert.deepEqual(
      timeline.map(x => ({ time: x.time, tone: x.tone, title: x.title })),
      [
        { time: '14:12', tone: 'scheduled', title: '1P42 departs' },
        { time: '16:03', tone: 'scheduled', title: 'Scheduled arrival' },
        { time: '16:11', tone: 'expected', title: 'Expected arrival' },
        { time: '16:15', tone: 'expected', title: 'Next departure · 1D34' },
        { time: '17:08', tone: '', title: 'Final arrival' },
      ],
    );
  });

  it('marks missed connections and handles multi-leg journeys', () => {
    const missedThreeLeg = {
      buffer: 8,
      legs: [
        { id: 1, from: 'A', to: 'B', train: '101', departure: '08:00', arrival: '09:00', delay: 0 },
        { id: 2, from: 'B', to: 'C', train: '202', departure: '09:30', arrival: '11:50', delay: 20 },
        { id: 3, from: 'C', to: 'D', train: '303', departure: '12:05', arrival: '13:00', delay: 0 },
      ],
    };

    const timeline = buildTimeline(missedThreeLeg);
    const expectedMid = timeline.find(x => x.title === 'Expected arrival');
    const missedDep = timeline.find(x => x.title === 'Next departure · 303');
    assert.equal(expectedMid.time, '12:10');
    assert.equal(expectedMid.tone, 'missed');
    assert.equal(missedDep.time, '12:05');
    assert.equal(missedDep.tone, 'missed');
    assert.match(missedDep.detail, /Missed \(-5 min window\)/);
  });
});

it('repairs the 33538 to 63111 midnight transfer and still detects a genuine miss', () => {
  const date = '2026-12-19';
  const trip = repairItinerary({date, buffer:8, legs:[
    {train:'33538', departure:'22:49', arrival:'23:14', travelDate:date, scheduledDay:0, arrivalDate:date},
    {train:'63111', departure:'00:10', arrival:'01:29', travelDate:date, scheduledDay:0, departureDate:date},
  ]});
  assert.equal(trip.legs[1].boardingDate,'2026-12-20');
  assert.equal(getRisk(trip).transferWindow,56);
  assert.equal(getRisk(trip).margin,48);
  trip.legs[0].delay=60;
  assert.equal(getRisk(trip).level,'MISSED');
});

it('advances overnight arrivals across New Year without adding an extra day', () => {
  const trip=dateItinerary({date:'2026-12-31',legs:[
    {departure:'23:45',arrival:'00:10'}, {departure:'00:30',arrival:'01:00'},
  ]});
  assert.equal(trip.legs[0].arrivalDate,'2027-01-01');
  assert.equal(trip.legs[1].boardingDate,'2027-01-01');
  assert.equal(getRisk(trip).transferWindow,20);
});

it('recalculates connection risk from fresh live arrival/departure times and ignores expired live risk data', () => {
  const now = Date.now();
  const journey = {
    buffer: 8,
    legs: [
      { id: 1, train: '101', from: 'A', to: 'B', departure: '08:00', arrival: '09:00', delay: 0, scheduledDelay: 0 },
      { id: 2, train: '202', from: 'B', to: 'C', departure: '09:30', arrival: '11:00', delay: 0, scheduledDelay: 0 },
    ],
  };
  assert.equal(getRisk(journey).level, 'LOW');

  journey.legs[0] = { ...journey.legs[0], liveExpectedArrival: '09:25', liveDelay: 25, liveStatusAt: new Date(now).toISOString() };
  assert.equal(getRisk(journey).level, 'HIGH RISK');

  journey.legs[0] = { ...journey.legs[0], liveExpectedArrival: '09:35', liveStatusAt: new Date(now).toISOString() };
  assert.equal(getRisk(journey).level, 'MISSED');

  journey.legs[0] = { ...journey.legs[0], liveExpectedArrival: '09:35', liveDelay: 35, scheduledDelay: 0, liveStatusAt: new Date(now - 16 * 60 * 1000).toISOString() };
  assert.equal(getRisk(journey).level, 'LOW', 'expired ETA and delay must not drive the current risk bar');

  const departureJourney = {
    buffer: 8,
    legs: [
      { id: 1, train: '101', from: 'A', to: 'B', departure: '08:00', arrival: '09:00', delay: 0 },
      { id: 2, train: '202', from: 'B', to: 'C', departure: '09:30', arrival: '11:00', delay: 0, liveExpectedDeparture: '09:05', liveStatusAt: new Date(now).toISOString() },
    ],
  };
  assert.equal(getRisk(departureJourney).level, 'HIGH RISK', 'the connecting train live departure must update the transfer window');
  departureJourney.legs[1] = { ...departureJourney.legs[1], liveExpectedDeparture: '08:55' };
  assert.equal(getRisk(departureJourney).level, 'MISSED', 'a live departure before arrival must not wrap into the next day');
});
