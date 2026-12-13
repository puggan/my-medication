/** Shared with the client, so this file imports nothing. */

/** JSON shapes sent to the client; tablet counts are plain numbers, so 1.5 is a tablet and a half. */

export interface OverviewMedication {
    id: number;
    name: string;
    /** What every amount of it is counted in. */
    unit: 'tablet' | 'E' | 'piece';
    packageSize: number;
    /** What opening one package puts in an open organizer, when less than a package. */
    openSize: number | null;
    /** The prescription's dosage text and where it is kept. */
    usage: string | null;
    storage: string | null;
    /** Per organizer id. */
    doses: Record<number, number>;
    tier1: Record<number, number>;
    tier2: number;
    tier3: number;
    /** Next pickup of any kind and next doctor contact, however far ahead. */
    nextPickup?: string;
    nextReorder?: string;
    /** The first day the 2/3 rule allows the next pickup, after the last recorded one. */
    pickableFrom?: string;
}

export type OverviewEvent =
    | {
          action: 'refill';
          organizerId: number;
          organizerName: string;
          /** slots: filled by days, all its medications at once; open: one medication's package opened. */
          kind: 'slots' | 'open';
          /** The last day the organizer still has tablets: refill it that evening at the latest. */
          actionDate: string;
          /** From when it can be refilled, a container being free. */
          availableFrom: string;
          /** Once it can be refilled: the earliest day a refill can be recorded on, up to today. */
          refillFrom?: string;
          /**
           * Per day from refillFrom to today, for a refill done that day: refilling n days fills it until
           * filledUntil + n, n up to maxDays, and byDays[medicationId][n - 1] is the amount for n days.
           */
          fills?: Record<string, { filledUntil: string; maxDays: number; byDays: Record<number, number[]> }>;
          runsOut: string;
          /** A full refill today. */
          items: { medicationId: number; name: string; tablets: number }[];
      }
    | {
          action: 'pickup' | 'pickup-before-expiry' | 'contact-doctor';
          medicationId: number;
          medicationName: string;
          actionDate: string;
          runsOut: string;
          packages?: number;
          /** A pickup from the new prescription, which has to be renewed first. */
          needsRenewal?: boolean;
          /** The first day the 2/3 rule allows the pickup. */
          pickableFrom?: string;
          expiresOn?: string;
      };

export interface Overview {
    today: string;
    /** Whose medications these are; the one logged in may be someone they trust. */
    user: string;
    organizers: { id: number; name: string }[];
    medications: OverviewMedication[];
    events: OverviewEvent[];
}
