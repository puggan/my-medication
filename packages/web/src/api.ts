import { and, asc, eq } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import {
    calculatedStock,
    lastRefillDate,
    loadPlanInput,
    plan,
    recordCount,
    recordDrop,
    recordPickup,
    recordRefill,
    recordRenew,
    organizerFill,
    refillAmount,
    today,
} from '@med/core';
import { medication, organizer, trust, user, type Db, type Tx, type User } from '@med/db';
import {
    AuthError,
    currentLogin,
    loginOptions,
    logout,
    normalizeUsername,
    registrationOptions,
    verifyLogin,
    verifyRegistration,
} from './auth.ts';
import { createFeed } from './calendar.ts';
import { overview } from './overview.ts';

/** A request the user can fix; answered with 400 and the message. */
class InputError extends Error {}

function positiveInt(name: string, value: unknown): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new InputError(`${name} must be a whole number above 0`);
    return value;
}

/** Tablets as a number with at most two decimals, converted to hundredths. */
function tabletCount(name: string, value: unknown, { allowZero = false } = {}): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
        throw new InputError(`${name} must be a number of tablets`);
    }
    const hundredths = Math.round(value * 100);
    if (Math.abs(hundredths - value * 100) > 1e-6) throw new InputError(`${name} can have at most two decimals`);
    return hundredths;
}

/** An optional amount in SEK with at most two decimals, as the decimal string stored. */
function optionalMoney(name: string, value: unknown): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new InputError(`${name} must be an amount`);
    const cents = Math.round(value * 100);
    if (Math.abs(cents - value * 100) > 1e-6) throw new InputError(`${name} can have at most two decimals`);
    return (cents / 100).toFixed(2);
}

function dateString(name: string, value: unknown): string {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
        throw new InputError(`${name} must be a date`);
    }
    return value;
}

async function ownMedication(db: Db | Tx, owner: User, id: unknown) {
    const [med] = await db
        .select()
        .from(medication)
        .where(and(eq(medication.id, positiveInt('medicationId', id)), eq(medication.userId, owner.id)));
    if (!med) throw new InputError('No such medication');
    return med;
}

async function ownOrganizer(db: Db | Tx, owner: User, id: unknown) {
    const [box] = await db
        .select()
        .from(organizer)
        .where(and(eq(organizer.id, positiveInt('organizerId', id)), eq(organizer.userId, owner.id)));
    if (!box) throw new InputError('No such organizer');
    return box;
}

/** The views someone may switch to: their own first, then those of people who trust them. */
async function viewsFor(db: Db, viewer: User): Promise<{ name: string; write: boolean }[]> {
    const givers = await db
        .select({ name: user.name, level: trust.level })
        .from(trust)
        .innerJoin(user, eq(user.id, trust.giverId))
        .where(eq(trust.trustedId, viewer.id))
        .orderBy(asc(user.name));
    return [{ name: viewer.name, write: true }, ...givers.map((row) => ({ name: row.name, write: row.level === 'write' }))];
}

async function body(c: Context): Promise<Record<string, unknown>> {
    const value: unknown = await c.req.json().catch(() => undefined);
    if (typeof value !== 'object' || value === null) throw new InputError('Expected a JSON object');
    return value as Record<string, unknown>;
}

export function api(db: Db) {
    /** user is whose medications are shown and changed; actor is the one logged in, who records it. */
    const app = new Hono<{ Variables: { user: User; actor: User; canWrite: boolean; passkeyId: number } }>();

    /** Refuse a write in a view the one logged in may only see. */
    const requireWrite = (c: Context) => {
        if (!c.get('canWrite')) throw new InputError(`You may only see ${c.get('user').name}'s medications`);
    };

    app.onError((error, c) => {
        if (error instanceof InputError || error instanceof AuthError) return c.json({ error: error.message }, 400);
        console.error(error);
        return c.json({ error: 'Something went wrong on the server' }, 500);
    });

    app.get('/me', async (c) => {
        const login = await currentLogin(db, c);
        if (login.state === 'anonymous') return c.json({ state: 'anonymous' });
        if (login.state === 'pending') {
            return c.json({ state: 'pending', username: login.passkey.requestedName, pairingCode: login.passkey.pairingCode });
        }
        return c.json({ state: 'approved', username: login.user.name, views: await viewsFor(db, login.user) });
    });

    app.post('/login/options', async (c) => {
        const username = normalizeUsername((await body(c)).username);
        const options = await loginOptions(db, c, username);
        return options ? c.json({ mode: 'login', options }) : c.json({ mode: 'register', options: await registrationOptions(db, c, username) });
    });

    app.post('/register/options', async (c) => {
        const username = normalizeUsername((await body(c)).username);
        return c.json({ mode: 'register', options: await registrationOptions(db, c, username) });
    });

    app.post('/register/verify', async (c) => {
        await verifyRegistration(db, c, (await body(c)) as never);
        return c.json({ ok: true });
    });

    app.post('/login/verify', async (c) => {
        await verifyLogin(db, c, (await body(c)) as never);
        return c.json({ ok: true });
    });

    app.post('/logout', (c) => {
        logout(c);
        return c.json({ ok: true });
    });

    // Everything below needs an approved passkey. The X-Med-As header picks whose view it is: the
    // user's own, or that of someone who trusts them
    app.use('*', async (c, next) => {
        const login = await currentLogin(db, c);
        if (login.state !== 'approved') return c.json({ error: 'Not logged in' }, 401);
        const as = c.req.header('x-med-as');
        let owner = login.user;
        let canWrite = true;
        if (as !== undefined && as !== '' && as !== login.user.name) {
            const [giver] = await db
                .select({ user, level: trust.level })
                .from(trust)
                .innerJoin(user, eq(user.id, trust.giverId))
                .where(and(eq(trust.trustedId, login.user.id), eq(user.name, as)));
            if (!giver) return c.json({ error: `You don't have ${as}'s trust` }, 403);
            owner = giver.user;
            canWrite = giver.level === 'write';
        }
        c.set('user', owner);
        c.set('canWrite', canWrite);
        c.set('actor', login.user);
        c.set('passkeyId', login.passkey.id);
        await next();
    });

    app.get('/overview', async (c) => {
        const owner = c.get('user');
        return c.json(overview(await loadPlanInput(db, owner), owner.name));
    });

    /** A new calendar feed URL, shown this once. */
    app.post('/feeds', async (c) => {
        const input = await body(c);
        const name = typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim() : 'Calendar';
        if (name.length > 64) throw new InputError('A feed name is at most 64 characters');
        return c.json({ url: await createFeed(db, c.get('passkeyId'), name) });
    });

    app.post('/refill', async (c) => {
        requireWrite(c);
        const owner = c.get('user');
        const input = await body(c);
        // Done on an earlier day, from the last refill on, when it is recorded late
        const date = input.date === undefined ? today() : dateString('date', input.date);
        if (date > today()) throw new InputError('A refill can not be recorded ahead');
        const count = await db.transaction(async (tx) => {
            const box = await ownOrganizer(tx, owner, input.organizerId);
            // An open organizer is refilled one medication at a time: opening one of its packages
            const only = box.kind === 'open' ? (await ownMedication(tx, owner, input.medicationId)).id : undefined;
            const planInput = await loadPlanInput(tx, owner, date);
            const last = lastRefillDate(planInput, box.id, only);
            if (last !== undefined && date < last) {
                throw new InputError(`The ${box.name} organizer was last refilled ${last}, the refill can not be earlier`);
            }
            const due = plan(planInput).events.filter(
                (event) =>
                    event.action === 'refill' &&
                    event.availableFrom! <= date &&
                    event.refill!.has(box.id) &&
                    (only === undefined || event.medicationId === only),
            );
            if (due.length === 0) throw new InputError(`The ${box.name} organizer is full`);
            // By days when asked, every medication up to the same day; otherwise up to full
            const fill = organizerFill(planInput, box.id, date);
            const days = input.days === undefined ? undefined : positiveInt('days', input.days);
            if (days !== undefined && days > fill.maxDays) {
                throw new InputError(`Only ${fill.maxDays} days fit in the ${box.name} organizer`);
            }
            let refilled = 0;
            for (const event of due) {
                const med = await ownMedication(tx, owner, event.medicationId);
                const planned = planInput.medications.find((m) => m.id === med.id)!;
                const amount =
                    days === undefined
                        ? refillAmount(planInput, planned, box.id, date)
                        : (fill.amounts.get(med.id)?.[days - 1] ?? 0);
                if (amount <= 0) continue;
                await recordRefill(tx, c.get('actor'), med, { amounts: new Map([[box.id, amount]]), date });
                refilled++;
            }
            return refilled;
        });
        return c.json({ ok: true, medications: count });
    });

    app.post('/pickup', async (c) => {
        requireWrite(c);
        const owner = c.get('user');
        const input = await body(c);
        await db.transaction(async (tx) => {
            const med = await ownMedication(tx, owner, input.medicationId);
            await recordPickup(tx, c.get('actor'), med, {
                packages: positiveInt('packages', input.packages),
                packageSize: positiveInt('packageSize', input.packageSize),
                pricePerPackage: optionalMoney('pricePerPackage', input.pricePerPackage),
                date: today(),
            });
        });
        return c.json({ ok: true });
    });

    app.post('/renew', async (c) => {
        requireWrite(c);
        const owner = c.get('user');
        const input = await body(c);
        await db.transaction(async (tx) => {
            const med = await ownMedication(tx, owner, input.medicationId);
            await recordRenew(tx, c.get('actor'), med, {
                tablets: tabletCount('tablets', input.tablets),
                packageSize: positiveInt('packageSize', input.packageSize),
                expiresOn: dateString('expiresOn', input.expiresOn),
                date: today(),
            });
        });
        return c.json({ ok: true });
    });

    /** With preview only the calculated stock is returned; otherwise the count is saved. */
    app.post('/count', async (c) => {
        const owner = c.get('user');
        const input = await body(c);
        const tier = input.tier;
        if (tier !== 1 && tier !== 2 && tier !== 3) throw new InputError('tier must be 1, 2 or 3');
        const date = today();
        const result = await db.transaction(async (tx) => {
            const med = await ownMedication(tx, owner, input.medicationId);
            const organizerId = tier === 1 ? (await ownOrganizer(tx, owner, input.organizerId)).id : undefined;
            if (input.preview !== true) requireWrite(c);
            if (input.preview === true) {
                const calculated = await calculatedStock(tx, owner, med, tier, organizerId, date);
                return { calculated: calculated / 100 };
            }
            const counted = tabletCount('tablets', input.tablets, { allowZero: true });
            const { calculated, missing } = await recordCount(
                tx,
                owner,
                med,
                { tier, organizerId, tablets: counted, date },
                c.get('actor'),
            );
            if (input.drop === true && missing !== 0) {
                await recordDrop(tx, c.get('actor'), med, { tier, organizerId, tablets: missing, date, note: 'Settles a count' });
            }
            return { calculated: calculated / 100, missing: missing / 100, dropped: input.drop === true && missing !== 0 };
        });
        return c.json({ ok: true, ...result });
    });

    return app;
}
