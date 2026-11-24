import { sql } from 'drizzle-orm';
import {
    boolean,
    char,
    check,
    customType,
    date,
    datetime,
    decimal,
    foreignKey,
    index,
    int,
    json,
    mysqlEnum,
    mysqlTable,
    smallint,
    tinyint,
    uniqueIndex,
    varchar,
} from 'drizzle-orm/mysql-core';

/** Tablet count; two decimals so half and quarter tablets fit. */
const tablets = () => decimal({ precision: 8, scale: 2, mode: 'string' });
const money = () => decimal({ precision: 10, scale: 2, mode: 'string' });
const day = () => date({ mode: 'string' });
const timestamp = () => datetime({ mode: 'string' });
/** Raw bytes; drizzle's own varbinary decodes them as a UTF-8 string, which breaks binary keys. */
const bytes = customType<{ data: Buffer; driverData: Buffer; config: { length: number } }>({
    dataType: (config) => `varbinary(${config!.length})`,
    fromDriver: (value) => Buffer.from(value),
});
const createdAt = () => timestamp().notNull().default(sql`CURRENT_TIMESTAMP`);

/**
 * Tiers stock moves through: 3 is what the pharmacy still holds on the prescription, 2 the
 * cupboard at home, 1 the pill organizers that drain by the dose every day. Tier 1 is kept per
 * organizer, all of them filled from the same tier 2 stock.
 */
export const tiers = [1, 2, 3] as const;
export type Tier = (typeof tiers)[number];

/**
 * Person whose medications are tracked, and who logs in on the web. Organizers can be refilled
 * whenever a day's room is free; pickups are planned so the cupboard manages a top-up every
 * refillWeekday (0 = Sunday).
 */
export const user = mysqlTable('user', {
    id: int({ unsigned: true }).autoincrement().primaryKey(),
    name: varchar({ length: 64 }).notNull().unique('user_name'),
    refillWeekday: tinyint({ unsigned: true }).notNull().default(0),
    /** How long before a refill a short cupboard is warned about (Sunday refill, Wednesday warning). */
    pickupWarningDays: tinyint({ unsigned: true }).notNull().default(4),
    /**
     * How long before a medication runs out to contact the doctor for a new prescription; renewing
     * takes days, but a month's stock in hand is recommended.
     */
    renewalLeadDays: tinyint({ unsigned: true }).notNull().default(30),
    createdAt: createdAt(),
}, () => [check('user_refill_weekday', sql`refill_weekday BETWEEN 0 AND 6`)]);

/**
 * Set of pill organizers for one time of day, e.g. two weekly morning containers. It holds
 * containers × containerDays and is refilled once a container is empty, back up to full.
 */
export const organizerKinds = ['slots', 'open'] as const;
export type OrganizerKind = (typeof organizerKinds)[number];

/**
 * kind slots: a pill organizer of day slots, filled a number of days at a time (containers and
 * containerDays give its size). kind open: a place holding opened packages, refilled by opening a
 * new one when the last runs out (containers and containerDays unused).
 */
export const organizer = mysqlTable(
    'organizer',
    {
        id: int({ unsigned: true }).autoincrement().primaryKey(),
        userId: int({ unsigned: true }).notNull(),
        name: varchar({ length: 32 }).notNull(),
        kind: mysqlEnum(organizerKinds).notNull().default('slots'),
        containers: tinyint({ unsigned: true }).notNull().default(1),
        containerDays: tinyint({ unsigned: true }).notNull().default(7),
        createdAt: createdAt(),
    },
    (t) => [
        uniqueIndex('organizer_user_name').on(t.userId, t.name),
        foreignKey({ name: 'organizer_user', columns: [t.userId], foreignColumns: [user.id] }),
        check('organizer_size', sql`containers > 0 AND container_days > 0`),
    ],
);

/** What a medication is counted in; all amounts and doses are in this unit. */
export const medicationUnits = ['tablet', 'E', 'piece'] as const;
export type MedicationUnit = (typeof medicationUnits)[number];

/**
 * packageSize is the usual package, in unit; actual pickups record what they got, and prices go in
 * price. openSize is what opening one package puts in an open organizer, when that is less than a
 * package: a pen out of a box of ten.
 */
export const medication = mysqlTable(
    'medication',
    {
        id: int({ unsigned: true }).autoincrement().primaryKey(),
        userId: int({ unsigned: true }).notNull(),
        name: varchar({ length: 128 }).notNull(),
        unit: mysqlEnum(medicationUnits).notNull().default('tablet'),
        packageSize: smallint({ unsigned: true }).notNull(),
        openSize: smallint({ unsigned: true }),
        /** The prescription's dosage text, e.g. "1 tablet as needed, max 3 a day". */
        usage: varchar({ length: 255 }),
        /** Where it is kept when that matters, e.g. "Fridge". */
        storage: varchar({ length: 64 }),
        createdAt: createdAt(),
    },
    (t) => [
        uniqueIndex('medication_user_name').on(t.userId, t.name),
        foreignKey({ name: 'medication_user', columns: [t.userId], foreignColumns: [user.id] }),
        check('medication_package_size', sql`package_size > 0`),
        check('medication_open_size', sql`open_size IS NULL OR (open_size > 0 AND open_size <= package_size)`),
    ],
);

export const trustLevels = ['read', 'write'] as const;
export type TrustLevel = (typeof trustLevels)[number];

/**
 * giverId lets trustedId switch to their view on the web: level read to see their medications,
 * write also to act for them, recording pickups, refills and the rest as done by trustedId.
 */
export const trust = mysqlTable(
    'trust',
    {
        id: int({ unsigned: true }).autoincrement().primaryKey(),
        giverId: int({ unsigned: true }).notNull(),
        trustedId: int({ unsigned: true }).notNull(),
        level: mysqlEnum(trustLevels).notNull().default('write'),
        createdAt: createdAt(),
    },
    (t) => [
        uniqueIndex('trust_giver_trusted').on(t.giverId, t.trustedId),
        foreignKey({ name: 'trust_giver', columns: [t.giverId], foreignColumns: [user.id] }),
        foreignKey({ name: 'trust_trusted', columns: [t.trustedId], foreignColumns: [user.id] }),
        check('trust_not_self', sql`giver_id <> trusted_id`),
    ],
);

/**
 * Daily dose put in one organizer, from startDate until the next row for the same organizer;
 * 0 ends it there. A medication taken morning and evening has rows for both organizers.
 */
export const dose = mysqlTable(
    'dose',
    {
        id: int({ unsigned: true }).autoincrement().primaryKey(),
        medicationId: int({ unsigned: true }).notNull(),
        organizerId: int({ unsigned: true }).notNull(),
        startDate: day().notNull(),
        perDay: tablets().notNull(),
        createdAt: createdAt(),
    },
    (t) => [
        uniqueIndex('dose_medication_organizer_start').on(t.medicationId, t.organizerId, t.startDate),
        foreignKey({ name: 'dose_medication', columns: [t.medicationId], foreignColumns: [medication.id] }),
        foreignKey({ name: 'dose_organizer', columns: [t.organizerId], foreignColumns: [organizer.id] }),
        check('dose_per_day', sql`per_day >= 0`),
    ],
);

/**
 * Confirmed movement of tablets, dated at the end of the day it happened:
 * - renew: a new prescription adds to tier 3, usable until expiresOn
 * - pickup: tier 3 to 2, packages of packageSize as bought (brands differ), taken from the
 *   prescription that expires first
 * - refill: tier 2 to 1, into organizerId
 * - drop: tablets leave tier (lost, broken, expired) to match a count; negative when found.
 *   A tier 1 drop names the organizer.
 * The daily drain of tier 1 is calculated from dose, never stored.
 */
export const transferKinds = ['renew', 'pickup', 'refill', 'drop'] as const;
export type TransferKind = (typeof transferKinds)[number];

export const transfer = mysqlTable(
    'transfer',
    {
        id: int({ unsigned: true }).autoincrement().primaryKey(),
        medicationId: int({ unsigned: true }).notNull(),
        kind: mysqlEnum(transferKinds).notNull(),
        date: day().notNull(),
        tablets: tablets().notNull(),
        /** Only for drop: the tier the tablets left. */
        tier: tinyint({ unsigned: true }),
        /** The organizer of a refill, or of a tier 1 drop. */
        organizerId: int({ unsigned: true }),
        packages: smallint({ unsigned: true }),
        packageSize: smallint({ unsigned: true }),
        /** Only for renew: the last day the prescription can be picked up. */
        expiresOn: day(),
        note: varchar({ length: 255 }),
        /**
         * False for a pickup from before tracking started: it moves no stock, as the opening stock
         * already holds it, but the 2/3 rule counts from it.
         */
        countsInStock: boolean().notNull().default(true),
        createdBy: int({ unsigned: true }).notNull(),
        createdAt: createdAt(),
        updatedAt: timestamp(),
    },
    (t) => [
        index('transfer_medication_date').on(t.medicationId, t.date),
        foreignKey({ name: 'transfer_medication', columns: [t.medicationId], foreignColumns: [medication.id] }),
        foreignKey({ name: 'transfer_organizer', columns: [t.organizerId], foreignColumns: [organizer.id] }),
        foreignKey({ name: 'transfer_created_by', columns: [t.createdBy], foreignColumns: [user.id] }),
        check('transfer_drop_tier', sql`(kind = 'drop') = (tier IS NOT NULL) AND (tier IS NULL OR tier BETWEEN 1 AND 3)`),
        check('transfer_tablets', sql`kind = 'drop' OR tablets > 0`),
        check('transfer_organizer_tier', sql`(organizer_id IS NOT NULL) = (kind = 'refill' OR tier = 1)`),
        check('transfer_counts_in_stock', sql`counts_in_stock OR kind = 'pickup'`),
        check('transfer_expires', sql`(kind = 'renew') = (expires_on IS NOT NULL)`),
        check('transfer_packages', sql`(packages IS NULL) = (package_size IS NULL) AND (packages IS NULL OR kind = 'pickup')`),
    ],
);

/**
 * What a tier actually held at the end of countedOn. Counts don't change the calculated stock:
 * a difference is settled with a drop, or by repairing the transfer that was wrong.
 */
export const stockCount = mysqlTable(
    'stock_count',
    {
        id: int({ unsigned: true }).autoincrement().primaryKey(),
        medicationId: int({ unsigned: true }).notNull(),
        tier: tinyint({ unsigned: true }).notNull(),
        /** Set exactly for tier 1 counts. */
        organizerId: int({ unsigned: true }),
        countedOn: day().notNull(),
        tablets: tablets().notNull(),
        createdBy: int({ unsigned: true }).notNull(),
        createdAt: createdAt(),
    },
    (t) => [
        index('stock_count_medication_date').on(t.medicationId, t.countedOn),
        foreignKey({ name: 'stock_count_medication', columns: [t.medicationId], foreignColumns: [medication.id] }),
        foreignKey({ name: 'stock_count_organizer', columns: [t.organizerId], foreignColumns: [organizer.id] }),
        foreignKey({ name: 'stock_count_created_by', columns: [t.createdBy], foreignColumns: [user.id] }),
        check('stock_count_tier', sql`tier BETWEEN 1 AND 3 AND (tier = 1) = (organizer_id IS NOT NULL)`),
        check('stock_count_tablets', sql`tablets >= 0`),
    ],
);

/**
 * WebAuthn credential registered from the web for requestedName. It starts out pending, shown with
 * pairingCode, and only the CLI can connect it to a user and approve it. A pending key can log in,
 * but only to be told it waits for approval; revoked keys can't log in at all.
 */
export const passkey = mysqlTable(
    'passkey',
    {
        id: int({ unsigned: true }).autoincrement().primaryKey(),
        userId: int({ unsigned: true }),
        requestedName: varchar({ length: 64 }).notNull(),
        credentialId: bytes({ length: 1023 }).notNull(),
        publicKey: bytes({ length: 1023 }).notNull(),
        signCount: int({ unsigned: true }).notNull().default(0),
        transports: json().$type<string[]>(),
        /** Browser and OS from the User-Agent at registration. */
        label: varchar({ length: 255 }).notNull(),
        /** Set from the CLI, to tell apart devices with the same label. */
        name: varchar({ length: 64 }),
        pairingCode: char({ length: 6 }).notNull(),
        createdAt: createdAt(),
        approvedAt: timestamp(),
        revokedAt: timestamp(),
        lastUsedAt: timestamp(),
    },
    (t) => [
        uniqueIndex('passkey_credential').on(t.credentialId),
        index('passkey_pairing_code').on(t.pairingCode),
        index('passkey_requested_name').on(t.requestedName),
        foreignKey({ name: 'passkey_user', columns: [t.userId], foreignColumns: [user.id] }),
        check('passkey_approved_user', sql`approved_at IS NULL OR user_id IS NOT NULL`),
    ],
);

/** Currencies prices can be in; only SEK for now. */
export const currencies = ['SEK'] as const;
export type Currency = (typeof currencies)[number];

/**
 * What a package cost on date, from a receipt. transferId links the pickup it was paid at; prices
 * from before tracking started have none. The yearly cost is calculated from these and the dose.
 */
export const price = mysqlTable(
    'price',
    {
        id: int({ unsigned: true }).autoincrement().primaryKey(),
        medicationId: int({ unsigned: true }).notNull(),
        transferId: int({ unsigned: true }),
        date: day().notNull(),
        /** Brand and strength as sold, e.g. "Glimepirid Actavis 1mg". */
        product: varchar({ length: 128 }),
        packageSize: smallint({ unsigned: true }).notNull(),
        pricePerPackage: money().notNull(),
        currency: char({ length: 3, enum: currencies }).notNull().default('SEK'),
        createdBy: int({ unsigned: true }).notNull(),
        createdAt: createdAt(),
    },
    (t) => [
        index('price_medication_date').on(t.medicationId, t.date),
        uniqueIndex('price_transfer').on(t.transferId),
        foreignKey({ name: 'price_medication', columns: [t.medicationId], foreignColumns: [medication.id] }),
        foreignKey({ name: 'price_transfer_fk', columns: [t.transferId], foreignColumns: [transfer.id] }).onDelete('set null'),
        foreignKey({ name: 'price_created_by', columns: [t.createdBy], foreignColumns: [user.id] }),
        check('price_package_size', sql`package_size > 0`),
        check('price_per_package', sql`price_per_package >= 0`),
        check('price_currency', sql`currency = 'SEK'`),
    ],
);

/**
 * Calendar subscription URL, created from the web by a logged-in passkey. Only a SHA-256 hash of the
 * token is stored; the URL is shown once. It works while neither it nor that passkey is revoked.
 */
export const calendarFeed = mysqlTable(
    'calendar_feed',
    {
        id: int({ unsigned: true }).autoincrement().primaryKey(),
        passkeyId: int({ unsigned: true }).notNull(),
        tokenHash: char({ length: 64 }).notNull(),
        name: varchar({ length: 64 }).notNull(),
        createdAt: createdAt(),
        lastFetchedAt: timestamp(),
        revokedAt: timestamp(),
    },
    (t) => [
        uniqueIndex('calendar_feed_token_hash').on(t.tokenHash),
        foreignKey({ name: 'calendar_feed_passkey', columns: [t.passkeyId], foreignColumns: [passkey.id] }),
    ],
);

export type User = typeof user.$inferSelect;
export type Organizer = typeof organizer.$inferSelect;
export type Trust = typeof trust.$inferSelect;
export type Medication = typeof medication.$inferSelect;
export type Dose = typeof dose.$inferSelect;
export type Transfer = typeof transfer.$inferSelect;
export type StockCount = typeof stockCount.$inferSelect;
export type Passkey = typeof passkey.$inferSelect;
export type CalendarFeed = typeof calendarFeed.$inferSelect;
export type Price = typeof price.$inferSelect;
