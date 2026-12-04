// Hourly: staff-level numbers to SetMo (POST /api/realcalls/numbers, HMAC-signed).
//
// To build: per customer, the staff members with newly graded calls since the
// last run: { staffUserId, officeId, graded, averageSkillScores }. No call
// words, outcomes, call types or times, ever.
export async function handler(): Promise<void> {
  throw new Error("numbers to SetMo isn't built yet");
}
