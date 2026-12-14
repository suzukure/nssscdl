export interface StudentAuthLimits {
  magicMinute: number;
  magicHour: number;
  destinationMinute: number;
  destinationHour: number;
  destinationDay: number;
  googleMinute: number;
}

export const initialStudentAuthLimits: Readonly<StudentAuthLimits> = Object.freeze({
  magicMinute: 20, magicHour: 100,
  destinationMinute: 1, destinationHour: 5, destinationDay: 10,
  googleMinute: 30,
});

export type StudentRateOutcome =
  | { status: "committed" }
  | { status: "limited"; retryAfter: number }
  | { status: "not-started" | "rolled-back" | "unknown" };

export interface StudentSourceRate {
  // Trusted platform input only. Google start and callback share this method.
  reserveMagicSource(platformIp: string): Promise<StudentRateOutcome>;
  reserveGoogleSource(platformIp: string): Promise<StudentRateOutcome>;
}
