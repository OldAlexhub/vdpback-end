// Reviewed Schedule A references, keyed to the supplied document, not generic
// Uber defaults. These are contract requirements, not proof of eligibility.
const rule = (label, requirement, page) => ({ label, requirement, page });
const qualifying = (page) => rule('Qualifying supply hours', 'Use available online hours in the defined service area. Exclude paused, break, offline and out-of-area time. Unapproved excess hours are subject to the contract allowance conditions.', page);
const legacyQuality = (page) => rule('Acceptance / driver cancellation incentive', '95% or higher acceptance AND 4% or lower driver cancellation: 10% of base rate. 92%–94.99% acceptance and 4.01%–5% cancellation: 5%. Use the lower qualifying band of the two measures; the core-hours gate also applies.', page);
const utilization = (page) => rule('Vehicle utilization', '(En-route hours + on-trip hours) ÷ online hours. The target is set for the relevant month; the example 70% is not a standing target. The text says 5% of core rate while its example uses base rate; confirm the applicable terms.', page);
const modern = (start, end, days, checkpoint) => [
  qualifying(12),
  rule('Core operating window', `100% of contracted supply hours must fall within ${start}–${end}, ${days}.`, 12),
  rule('Weekly assessment window', days === 'Monday–Friday' ? 'Monday 06:00 through Friday 20:00, in the service location’s time zone.' : 'Monday 04:00 through the next Monday 04:00, in the service location’s time zone.', 13),
  rule('Thursday checkpoint', `${checkpoint}% of contracted supply hours by close of Thursday. Shortfalls may lead to notified reallocation.`, 12),
  rule('Core / incentive structure', 'Core is 80% of the base rate; incentives are the remaining 20%. Core applies to supplied contract hours; incentives require the stated KPI conditions.', 13),
  rule('Contract-hours incentive', '98%–100% attainment: 15% of base rate; 96%–97.99%: 10%; 90%–95.99%: 5%; 89.99% and below: no incentive. Excess hours still require the contract’s authorization conditions.', 13),
  rule('Acceptance / driver cancellation incentive', 'Acceptance at least 95% AND driver cancellation at most 4%: 5% of base rate, subject to the hours gate. Otherwise this incentive is zero. Evaluate at provider fleet level for the contract week.', 13),
];
const standards = {
  'div2-uber': [qualifying(11),
    rule('Weekly assessment window', 'Monday 04:00 through the next Monday 04:00, Chicago local time.', 11),
    rule('Vehicle supply requirement', '90 supply hours per contracted vehicle each week. Separate rates for hours 1–70 and over 70 through 90 are blank in the supplied template. Do not substitute operator count for contracted vehicles.', 11),
    rule('Core operating window', 'At least 60% of service hours within 08:00–20:00, Monday–Saturday. The document also prints 384 hours; confirm the provider’s actual commitment rather than treating the example as universal.', 11),
    rule('Contract-hours incentive', 'Core is 65% of base rate. Hours attainment of 98%–100% gives 20% of base; 96%–97.99% gives 10%; 94%–95.99% gives 5%; 93.99% and below gives fares only. These are top-ups in addition to actual earnings, subject to all contract conditions.', 12),
    legacyQuality(12), utilization(13),
    rule('Source review', 'The zero-incentive acceptance/cancellation row leaves gaps and conflicts with the surrounding tiers. Confirm the executed terms before using an ambiguous band.', 12)],
  'div10-uber': [qualifying(11),
    rule('Weekly assessment window', 'Monday 04:00 through the next Monday 04:00, service location local time.', 12),
    rule('Vehicle supply requirement', 'Minimum equivalent of 90 supply hours per vehicle, up to contracted hours, for the stated core-rate guarantee. Hourly rate, unit count and weekly commitment are blank.', 11),
    rule('Continuous coverage', 'At least one vehicle in service every hour, seven days per week. Daily hour totals alone cannot prove continuous coverage.', 11),
    rule('Thursday checkpoint', '70% of contracted supply hours by close of Thursday; shortfalls may lead to notified reallocation.', 11),
    rule('Contract-hours incentive', 'Core is 65% of base. Hours attainment of 98%–100% gives 20% of base; 96%–97.99% gives 10%; 90%–95.99% gives 5%; 89.99% and below gives fares only. Top-ups depend on actual earnings and contract conditions.', 12),
    legacyQuality(12), utilization(13),
    rule('Source review', 'The template identifies Portland, PA and also refers to Chicago city limits. Confirm the correct service area and executed terms.', 11)],
  'div12-uber': [qualifying(11),
    rule('Weekly assessment window', 'Monday 04:00 through the next Monday 04:00, Philadelphia local time.', 12),
    rule('Vehicle supply requirement', 'Minimum equivalent of 90 supply hours per vehicle for the stated core guarantee. Start-up/full-scale rates, dates, units and commitments are blank.', 11),
    rule('Core operating window', 'At least 60% of contracted service hours within 08:00–20:00, Monday–Saturday. Sunday hours require written authorization.', 11),
    rule('Thursday checkpoint', '70% of contracted supply hours by close of Thursday; shortfalls may lead to notified reallocation.', 12),
    rule('Contract-hours incentive', 'Core is 65% of base. Hours attainment of 98%–100% gives 20% of base; 96%–97.99% gives 10%; 94%–95.99% gives 5%; 93.99% and below gives fares only. Top-ups depend on actual earnings and contract conditions.', 12),
    legacyQuality(13), utilization(13),
    rule('Source review', 'The service-area clause refers to Chicago despite the Philadelphia heading. The zero-incentive acceptance/cancellation row has gaps. Confirm the executed terms.', 11)],
  'div3-uber': modern('05:00', '22:00', 'Monday–Sunday', 70),
  'div14-uber': [...modern('06:00', '20:00', 'Monday–Friday', 80),
    rule('Source review', 'The supplied Division 14 Schedule A is headed Dallas, TX. Confirm its service area. Standard 04:00-to-04:00 daily reports cannot establish the Monday 06:00–Friday 20:00 contract window by themselves.', 12)],
};
export function reviewedUberStandards(documentId) { return standards[documentId] ? structuredClone(standards[documentId]) : null; }
