#!/usr/bin/env -S node --import tsx
import { parseArgs } from 'node:util';
import {
    addDays,
    formatTablets,
    fromDecimal,
    listedEvents,
    loadPlanInput,
    plan,
    recordCount,
    recordDrop,
    recordPickup,
    recordPrice,
    recordRefill,
    organizerFill,
    recordRenew,
    refillAmount,
} from '@med/core';
import { connectVerified, type Db } from '@med/db';
import { parseDate, parseMoney, parsePositiveInt, parseTablets, parseTier, today } from './input.ts';
import {
    addMedication,
    addOrganizer,
    findMedication,
    findOrganizer,
    findOrganizerFor,
    findUser,
    listMedications,
    listOrganizers,
    setDose,
    updateMedication,
} from './medication.ts';
import { listFeeds, revokeFeed } from './feed.ts';
import {
    approvePasskey,
    describePasskey,
    formatCode,
    listPasskeys,
    namePasskey,
    normalizeCode,
    passkeyState,
    revokePasskey,
} from './passkey.ts';
import { listPrices } from './price.ts';
import { addTrust, addUser, listTrust, listUsers, removeTrust } from './user.ts';
import { eventTable, stockTable } from './report.ts';
import { inTransaction } from './transaction.ts';

/** Most paid for prescription medicines per 12-month high-cost period (periods from 2025-07-01). */
const HIGH_COST_CAP = 3800;

const USAGE = `Usage:
  med stock [--date YYYY-MM-DD]
      Dose and stock per tier at the end of --date (default today).

  med events [--days 60] [--date YYYY-MM-DD]
      Actions due within --days of --date (default today): the next refill per medication and
      pickups, plus however far ahead the next pickup of each medication, and every doctor
      contact and pickup before expiry.

  med user list
  med user add <name>
      Users whose medications are tracked; a new one needs an organizer before medications.

  med trust list
  med trust add <giver> <trusted> [--level write|read]
  med trust remove <giver> <trusted>
      <trusted> may switch to <giver>'s view on the web: --level write (default) to see and act
      for them, read to see only. Adding it again changes the level.

  med organizer list
  med organizer add <name> --containers <n> [--container-days 7]
  med organizer add <name> --kind open
      Pill organizers for one time of day, e.g. "morning" with 2 weekly containers. Each is
      refilled once a container is empty, back up to containers × container days. An open
      organizer is a place holding opened packages instead, e.g. "living room": a new package
      (or --open-size of it, such as one pen) is opened when the last runs out.

  med medication list [--date YYYY-MM-DD]
      List medications with the dose per organizer in effect on --date (default today).

  med medication add <name> --per-day <n> --package-size <n> [--from YYYY-MM-DD] [details]
      Add a medication with its first dose in --organizer, starting --from (default today).

  med medication set <name> [--package-size <n>] [details]
      Change the default package size or the details:
        --unit tablet|E|piece   what doses, packages and stock are counted in (default tablet)
        --open-size <n>         what one opened package holds when less than a package, e.g. 450
                                for one pen out of a box of ten; "" makes it a whole package
        --usage <text>          the prescription's dosage, e.g. "1 tablet as needed, max 3 a day"
        --storage <text>        where it is kept when that matters, e.g. "Fridge"
      Amounts are in the unit: a prescription given in pickups is pickups × the amount of one.

  med dose set <name> <tablets per day> [--from YYYY-MM-DD]
      Change the dose in --organizer from --from (default today) on. 0 ends the medication there;
      a medication taken morning and evening has a dose in both organizers.

  med refill [<name>] [--organizer <name>] [--days <n>] [--date YYYY-MM-DD]
      Record the refills that can be done by --date (default today), a day's room being free, of
      every medication or only <name>, in every organizer or only --organizer, topping each up to
      full from what it holds that day. --days fills the organizer n more days instead, every
      medication up to the same day. --tablets with a <name> records one other amount instead.
      med events lists a refill on the last day the organizer still has tablets.

  med pickup <name> [--packages 1] [--package-size <tablets>] [--price <kr per package>] [--product <name>]
           [--date YYYY-MM-DD]
      Packages picked up at the pharmacy; the package size defaults to the medication's. --price
      also adds the price per package to the price history, with --product as sold.
      --before-tracking records a pickup from before the opening stock: it moves no stock, but the
      pharmacy's 2/3 rule (the next pickup once 2/3 is used) counts from it.

  med price list [<name>]
      Prices with the cost per year at today's dose, at full price and with the discount the
      high-cost cap gives over a year, and the yearly total from each medication's latest price.

  med price add <name> <kr per package> [--product <name>] [--package-size <tablets>] [--date YYYY-MM-DD]
      Price history in SEK, e.g. from receipts of pickups made before tracking started; --product
      is the brand and strength as sold, e.g. "Glimepirid Actavis 1mg".

  med renew <name> <tablets> --expires YYYY-MM-DD [--package-size <tablets>] [--date YYYY-MM-DD] [--note <text>]
      A prescription adding tablets to tier 3 on --date (default today), usable until --expires.
      A --package-size becomes the medication's default. What is left on a prescription when
      tracking starts is recorded the same way.

  med count <name> <tier> <tablets> [--date YYYY-MM-DD] [--drop]
      What tier 1-3 actually held at the end of --date (default today), compared with the
      calculation. Tier 1 counts are per --organizer. --drop also records the difference as a drop.

  med drop <name> <tier> <tablets> [--date YYYY-MM-DD] [--note <text>]
      Tablets that left tier 1-3 outside the normal flow (lost, broken, expired), dated at the end
      of --date (default today). Tier 1 drops are per --organizer. Negative tablets were found;
      opening stock is a negative drop (put -- after the options so a negative count is not read
      as one: drop --date D -- Name 1 -28).

  med passkey list
  med passkey approve <pairing code> [--user <name>] [--name <device name>]
  med passkey name <id or pairing code> <device name>
  med passkey revoke <id or pairing code>
      Passkeys registered on the web wait for approval here. Approving connects one to --user,
      by default the user named when it was registered. A name tells apart devices that look the
      same; an empty name ("") removes it.

  med feed list
  med feed revoke <id>
      Calendar feeds created on the web. A feed also stops working when the passkey that created
      it is revoked.

  --user <name> may be left out while there is only one user, and --organizer <name> while the
  medication is only in one organizer.
  --dry-run checks everything, then rolls back instead of saving.`;

const { positionals, values } = parseArgs({
    allowPositionals: true,
    allowNegative: false,
    options: {
        user: { type: 'string' },
        kind: { type: 'string', default: 'slots' },
        unit: { type: 'string' },
        'open-size': { type: 'string' },
        usage: { type: 'string' },
        storage: { type: 'string' },
        name: { type: 'string' },
        organizer: { type: 'string' },
        containers: { type: 'string' },
        'container-days': { type: 'string', default: '7' },
        date: { type: 'string' },
        from: { type: 'string' },
        'per-day': { type: 'string' },
        'package-size': { type: 'string' },
        price: { type: 'string' },
        note: { type: 'string' },
        expires: { type: 'string' },
        days: { type: 'string' },
        tablets: { type: 'string' },
        packages: { type: 'string', default: '1' },
        drop: { type: 'boolean', default: false },
        level: { type: 'string', default: 'write' },
        product: { type: 'string' },
        'before-tracking': { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h' },
    },
});
const [command, ...args] = positionals;
const dryRun = values['dry-run'];
const mark = dryRun ? '○' : '✓';

const commands: Record<string, { argc: number; run: (db: Db, args: string[]) => Promise<number> }> = {
    stock: { argc: 0, run: runStock },
    events: { argc: 0, run: runEvents },
    'passkey list': { argc: 0, run: runPasskeyList },
    'passkey approve': { argc: 1, run: runPasskeyApprove },
    'passkey name': { argc: 2, run: runPasskeyName },
    'passkey revoke': { argc: 1, run: runPasskeyRevoke },
    'feed list': { argc: 0, run: runFeedList },
    'feed revoke': { argc: 1, run: runFeedRevoke },
    'user list': { argc: 0, run: runUserList },
    'user add': { argc: 1, run: runUserAdd },
    'trust list': { argc: 0, run: runTrustList },
    'trust add': { argc: 2, run: runTrustAdd },
    'trust remove': { argc: 2, run: runTrustRemove },
    'organizer list': { argc: 0, run: runOrganizerList },
    'organizer add': { argc: 1, run: runOrganizerAdd },
    'medication list': { argc: 0, run: runMedicationList },
    'medication add': { argc: 1, run: runMedicationAdd },
    'medication set': { argc: 1, run: runMedicationSet },
    'dose set': { argc: 2, run: runDoseSet },
    refill: { argc: -1, run: runRefill },
    pickup: { argc: 1, run: runPickup },
    renew: { argc: 2, run: runRenew },
    'price list': { argc: -1, run: runPriceList },
    'price add': { argc: 2, run: runPriceAdd },
    count: { argc: 3, run: runCount },
    drop: { argc: 3, run: runDrop },
};
// Two-word commands take their second word from the positionals
const twoWord = command !== undefined && args[0] !== undefined ? `${command} ${args[0]}` : undefined;
const name = twoWord !== undefined && twoWord in commands ? twoWord : command;
const commandArgs = name === twoWord ? args.slice(1) : args;
const selected = name === undefined ? undefined : commands[name];
// argc -1 takes an optional single argument
const argcOk = selected && (selected.argc === -1 ? commandArgs.length <= 1 : selected.argc === commandArgs.length);
if (values.help || !selected || !argcOk) {
    console.error(USAGE);
    process.exit(values.help ? 0 : 2);
}

let db: Db;
try {
    db = await connectVerified();
} catch (error) {
    console.error(`✗ ${(error as Error).message}`);
    process.exit(1);
}
try {
    process.exitCode = await selected.run(db, commandArgs);
} catch (error) {
    console.error(`✗ ${(error as Error).message}`);
    process.exitCode = 1;
} finally {
    await db.$client.end();
}

async function runStock(db: Db): Promise<number> {
    const input = await loadPlanInput(db, await findUser(db, values.user), values.date && parseDate('--date', values.date));
    for (const line of stockTable(plan(input), input.organizers)) console.log(line);
    return 0;
}

async function runEvents(db: Db): Promise<number> {
    const input = await loadPlanInput(db, await findUser(db, values.user), values.date && parseDate('--date', values.date));
    const events = listedEvents(plan(input).events, input.today, parsePositiveInt('--days', values.days ?? '60'));
    for (const line of eventTable(events, input.organizers, input.today)) console.log(line);
    return 0;
}

async function runPasskeyList(db: Db): Promise<number> {
    const keys = await listPasskeys(db);
    if (keys.length === 0) console.log('No passkeys registered yet');
    for (const key of keys) {
        const state = passkeyState(key);
        const owner = state === 'pending' ? `wants ${key.requestedName}` : `user ${key.userName ?? '?'}`;
        const used = key.lastUsedAt === null ? 'never used' : `last used ${key.lastUsedAt}`;
        console.log(
            `#${key.id}  ${formatCode(key.pairingCode)}  ${state.padEnd(8)}  ${owner}  ${describePasskey(key)}  ` +
                `(registered ${key.createdAt}, ${used})`,
        );
    }
    return 0;
}

async function runPasskeyApprove(db: Db, [code]: string[]): Promise<number> {
    const { key, owner } = await inTransaction(db, dryRun, async (tx) => {
        const pending = (await listPasskeys(db)).find(
            (k) => passkeyState(k) === 'pending' && k.pairingCode === normalizeCode(code!),
        );
        const owner = await findUser(tx, values.user ?? pending?.requestedName);
        return { key: await approvePasskey(tx, code!, owner, values.name), owner };
    });
    const named = values.name === undefined ? key.label : `${values.name} (${key.label})`;
    console.log(`${mark} Approved passkey #${key.id}, ${named}, for ${owner.name}`);
    return 0;
}

async function runPasskeyName(db: Db, [idOrCode, name]: string[]): Promise<number> {
    const key = await inTransaction(db, dryRun, (tx) => namePasskey(tx, idOrCode!, name!));
    const what = name!.trim() === '' ? 'name removed' : `named "${name!.trim()}"`;
    console.log(`${mark} Passkey #${key.id} (${key.label}) ${what}`);
    return 0;
}

async function runPasskeyRevoke(db: Db, [idOrCode]: string[]): Promise<number> {
    const key = await inTransaction(db, dryRun, (tx) => revokePasskey(tx, idOrCode!));
    console.log(`${mark} Revoked passkey #${key.id}, ${describePasskey(key)}`);
    return 0;
}

async function runFeedList(db: Db): Promise<number> {
    const feeds = await listFeeds(db);
    if (feeds.length === 0) console.log('No calendar feeds yet');
    for (const { feed, passkey } of feeds) {
        const state = feed.revokedAt !== null ? 'revoked' : passkey.revokedAt !== null ? 'passkey revoked' : 'active';
        const fetched = feed.lastFetchedAt === null ? 'never fetched' : `last fetched ${feed.lastFetchedAt}`;
        console.log(
            `#${feed.id}  ${state.padEnd(15)}  ${feed.name}  from passkey #${passkey.id} ${describePasskey(passkey)}  ` +
                `(created ${feed.createdAt}, ${fetched})`,
        );
    }
    return 0;
}

async function runFeedRevoke(db: Db, [id]: string[]): Promise<number> {
    const feed = await inTransaction(db, dryRun, (tx) => revokeFeed(tx, parsePositiveInt('id', id!)));
    console.log(`${mark} Revoked calendar feed #${feed.id} (${feed.name})`);
    return 0;
}

async function runOrganizerList(db: Db): Promise<number> {
    for (const box of await listOrganizers(db, await findUser(db, values.user))) {
        console.log(`${box.name}: ${box.kind === 'open' ? 'open packages' : `${box.containers} × ${box.containerDays} days`}`);
    }
    return 0;
}

async function runOrganizerAdd(db: Db, [name]: string[]): Promise<number> {
    const kind = values.kind;
    if (kind !== 'slots' && kind !== 'open') throw new Error('--kind is slots or open');
    if (kind === 'slots' && values.containers === undefined) throw new Error('organizer add needs --containers');
    const input = {
        name: name!,
        kind,
        containers: kind === 'open' ? 1 : parsePositiveInt('--containers', values.containers!),
        containerDays: parsePositiveInt('--container-days', values['container-days']),
    } as const;
    const owner = await inTransaction(db, dryRun, async (tx) => {
        const owner = await findUser(tx, values.user);
        await addOrganizer(tx, owner, input);
        return owner;
    });
    const size = kind === 'open' ? 'open packages' : `${input.containers} × ${input.containerDays} days`;
    console.log(`${mark} Added organizer ${input.name} for ${owner.name}: ${size}`);
    return 0;
}

async function runUserList(db: Db): Promise<number> {
    for (const row of await listUsers(db)) console.log(`#${row.id}  ${row.name}  (since ${row.createdAt})`);
    return 0;
}

async function runUserAdd(db: Db, [name]: string[]): Promise<number> {
    await inTransaction(db, dryRun, (tx) => addUser(tx, name!));
    console.log(`${mark} Added user ${name}; next: med organizer add <name> --user ${name}`);
    return 0;
}

async function runTrustList(db: Db): Promise<number> {
    const rows = await listTrust(db);
    if (rows.length === 0) console.log('No trust given');
    for (const row of rows) {
        const may = row.level === 'write' ? 'may see and act for' : 'may see (only)';
        console.log(`${row.trusted} ${may} ${row.giver}  (since ${row.since})`);
    }
    return 0;
}

async function runTrustAdd(db: Db, [from, to]: string[]): Promise<number> {
    const level = values.level;
    if (level !== 'read' && level !== 'write') throw new Error('--level is write or read');
    const done = await inTransaction(db, dryRun, async (tx) => addTrust(tx, await findUser(tx, from), await findUser(tx, to), level));
    const may = level === 'write' ? 'see and act for' : 'see (only)';
    console.log(`${mark} ${to} may ${done === 'changed' ? 'now ' : ''}${may} ${from}`);
    return 0;
}

async function runTrustRemove(db: Db, [from, to]: string[]): Promise<number> {
    await inTransaction(db, dryRun, async (tx) => removeTrust(tx, await findUser(tx, from), await findUser(tx, to)));
    console.log(`${mark} ${to} may no longer see or act for ${from}`);
    return 0;
}

async function runMedicationList(db: Db): Promise<number> {
    const date = values.date === undefined ? today() : parseDate('--date', values.date);
    const owner = await findUser(db, values.user);
    const organizers = await listOrganizers(db, owner);
    const rows = await listMedications(db, owner, date);
    const width = Math.max(4, ...rows.map(({ med }) => med.name.length));
    const boxWidths = organizers.map((box) => Math.max(7, box.name.length));
    console.log(`${'Name'.padEnd(width)}  ${organizers.map((box, i) => box.name.padStart(boxWidths[i]!)).join('  ')}  Package  Unit    Opened  Details`);
    for (const { med, doses } of rows) {
        const perBox = organizers.map((box, i) => (doses.get(box.id) ?? '-').padStart(boxWidths[i]!));
        const details = [med.usage, med.storage].filter((part) => part !== null).join('; ');
        console.log(
            `${med.name.padEnd(width)}  ${perBox.join('  ')}  ${String(med.packageSize).padStart(7)}  ${med.unit.padEnd(6)}` +
                `  ${String(med.openSize ?? '-').padStart(6)}  ${details}`.trimEnd(),
        );
    }
    return 0;
}

/** --unit, --open-size, --usage and --storage; "" clears a text or the opened size. */
function medicationDetails() {
    const unit = values.unit;
    if (unit !== undefined && unit !== 'tablet' && unit !== 'E' && unit !== 'piece') throw new Error('--unit is tablet, E or piece');
    const text = (value: string | undefined) => (value === undefined ? undefined : value.trim() === '' ? null : value.trim());
    const openSize = values['open-size'];
    return {
        unit,
        openSize: openSize === undefined ? undefined : openSize === '' ? null : parsePositiveInt('--open-size', openSize),
        usage: text(values.usage),
        storage: text(values.storage),
    } as const;
}

async function runMedicationAdd(db: Db, [name]: string[]): Promise<number> {
    if (values['per-day'] === undefined || values['package-size'] === undefined) {
        throw new Error('medication add needs --per-day and --package-size');
    }
    const input = {
        name: name!,
        perDay: parseTablets('--per-day', values['per-day']),
        packageSize: parsePositiveInt('--package-size', values['package-size']),
        from: values.from === undefined ? today() : parseDate('--from', values.from),
    };
    const details = medicationDetails();
    const box = await inTransaction(db, dryRun, async (tx) => {
        const owner = await findUser(tx, values.user);
        const organizer = await findOrganizer(tx, owner, values.organizer);
        await addMedication(tx, owner, {
            ...input,
            organizer,
            unit: details.unit,
            openSize: details.openSize ?? undefined,
            usage: details.usage ?? undefined,
            storage: details.storage ?? undefined,
        });
        return organizer;
    });
    console.log(
        `${mark} Added ${input.name}: ${input.perDay}/day in ${box.name} from ${input.from}, package of ${input.packageSize}`,
    );
    return 0;
}

async function runMedicationSet(db: Db, [name]: string[]): Promise<number> {
    const changes = {
        packageSize: values['package-size'] === undefined ? undefined : parsePositiveInt('--package-size', values['package-size']),
        ...medicationDetails(),
    };
    await inTransaction(db, dryRun, async (tx) => {
        await updateMedication(tx, await findMedication(tx, await findUser(tx, values.user), name!), changes);
    });
    const described = Object.entries(changes)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${key} ${value === null ? 'removed' : value}`);
    console.log(`${mark} ${name}: ${described.join(', ')}`);
    return 0;
}

async function runDoseSet(db: Db, [name, perDay]: string[]): Promise<number> {
    const tablets = parseTablets('tablets per day', perDay!);
    const from = values.from === undefined ? today() : parseDate('--from', values.from);
    const box = await inTransaction(db, dryRun, async (tx) => {
        const owner = await findUser(tx, values.user);
        const organizer = await findOrganizer(tx, owner, values.organizer);
        await setDose(tx, await findMedication(tx, owner, name!), organizer, tablets, from);
        return organizer;
    });
    const what = Number(tablets) === 0 ? 'no longer taken' : `${tablets}/day`;
    console.log(`${mark} ${name} ${what} in ${box.name} from ${from}`);
    return 0;
}

async function runRefill(db: Db, [name]: string[]): Promise<number> {
    const date = values.date === undefined ? today() : parseDate('--date', values.date);
    if (values.tablets !== undefined && name === undefined) throw new Error('--tablets needs a medication name');
    const done = await inTransaction(db, dryRun, async (tx) => {
        const owner = await findUser(tx, values.user);
        if (values.tablets !== undefined) {
            const med = await findMedication(tx, owner, name!);
            const box = await findOrganizerFor(tx, owner, med, values.organizer);
            const tablets = fromDecimal(parseTablets('--tablets', values.tablets));
            await recordRefill(tx, owner, med, { amounts: new Map([[box.id, tablets]]), date });
            return [`${name}: ${formatTablets(tablets)} ${box.name}`];
        }
        const input = await loadPlanInput(tx, owner, date);
        // --days fills one organizer by days, every medication up to the same day
        const only =
            values.organizer !== undefined || values.days !== undefined
                ? await findOrganizer(tx, owner, values.organizer)
                : undefined;
        const fill = values.days === undefined ? undefined : organizerFill(input, only!.id, date);
        const days = values.days === undefined ? undefined : parsePositiveInt('--days', values.days);
        if (fill && days! > fill.maxDays) throw new Error(`Only ${fill.maxDays} days fit in the ${only!.name} organizer`);
        const due = plan(input)
            .events.filter(
                (event) =>
                    event.action === 'refill' && event.availableFrom! <= date && (name === undefined || event.medicationName === name),
            )
            // Top up to full from what each organizer holds that day, less than planned when early
            .map((event) => {
                const planned = input.medications.find((m) => m.id === event.medicationId)!;
                const boxes = [...event.refill!.keys()].filter((id) => only === undefined || id === only.id);
                return {
                    name: event.medicationName,
                    amounts: new Map(
                        boxes
                            .map((id) => {
                                const amount = fill ? (fill.amounts.get(planned.id)?.[days! - 1] ?? 0) : refillAmount(input, planned, id, date);
                                return [id, amount] as const;
                            })
                            .filter(([, n]) => n > 0),
                    ),
                };
            })
            .filter((event) => event.amounts.size > 0);
        const what = [name, only?.name].filter((part) => part !== undefined).join(' in ');
        if (due.length === 0) throw new Error(`No refill due by ${date}${what === '' ? '' : ` for ${what}`}`);
        const lines: string[] = [];
        for (const event of due) {
            await recordRefill(tx, owner, await findMedication(tx, owner, event.name), { amounts: event.amounts, date });
            const amounts = [...event.amounts].map(
                ([id, n]) => `${formatTablets(n)} ${input.organizers.find((box) => box.id === id)!.name}`,
            );
            lines.push(`${event.name}: ${amounts.join(' + ')}`);
        }
        return { lines, filled: fill && `${only!.name} organizer filled until ${addDays(fill.filledUntil, days!)}` };
    });
    if (Array.isArray(done)) {
        for (const line of done) console.log(`${mark} Refilled ${line} on ${date}`);
    } else {
        for (const line of done.lines) console.log(`${mark} Refilled ${line} on ${date}`);
        if (done.filled) console.log(`  ${done.filled}`);
    }
    return 0;
}

async function runPickup(db: Db, [name]: string[]): Promise<number> {
    const date = values.date === undefined ? today() : parseDate('--date', values.date);
    const packages = parsePositiveInt('--packages', values.packages);
    const pricePerPackage = values.price === undefined ? undefined : parseMoney('--price', values.price);
    const size = await inTransaction(db, dryRun, async (tx) => {
        const owner = await findUser(tx, values.user);
        const med = await findMedication(tx, owner, name!);
        const packageSize =
            values['package-size'] === undefined ? med.packageSize : parsePositiveInt('--package-size', values['package-size']);
        await recordPickup(tx, owner, med, {
            packages,
            packageSize,
            pricePerPackage,
            product: values.product,
            date,
            note: values.note,
            beforeTracking: values['before-tracking'],
        });
        return packageSize;
    });
    const paid = pricePerPackage === undefined ? '' : `, ${pricePerPackage} SEK per package`;
    const rule = values['before-tracking'] ? ' (before tracking: for the 2/3 rule only, no stock moved)' : '';
    console.log(`${mark} ${name}: picked up ${packages} × ${size} = ${packages * size} tablets on ${date}${paid}${rule}`);
    return 0;
}

async function runPriceList(db: Db, [name]: string[]): Promise<number> {
    const owner = await findUser(db, values.user);
    const prices = await listPrices(db, owner, name);
    if (prices.length === 0) {
        console.log(name === undefined ? 'No prices recorded yet' : `No prices recorded for ${name}`);
        return 0;
    }
    // Yearly cost at today's total dose, as the high-cost protection counts per year
    const date = today();
    const perDay = new Map<number, number>();
    for (const { med, doses } of await listMedications(db, owner, date)) {
        perDay.set(med.id, [...doses.values()].reduce((sum, dose) => sum + Number(dose), 0));
    }
    const yearly = (row: (typeof prices)[number]) =>
        (Number(row.pricePerPackage) / row.packageSize) * (perDay.get(row.medicationId) ?? 0) * 365;
    const kr = (amount: number) => `${Math.round(amount)} kr`;

    // The high-cost protection caps what is paid per period, which works out as one discount
    // rate over the whole year once the full-price total is above the cap
    const latest = new Map<number, (typeof prices)[number]>();
    for (const row of prices) latest.set(row.medicationId, row);
    const total = [...latest.values()].reduce((sum, row) => sum + yearly(row), 0);
    const share = total > HIGH_COST_CAP ? HIGH_COST_CAP / total : 1;

    console.log(`${'Date'.padEnd(10)}  ${'Medication'.padEnd(14)}  ${'Package'.padStart(18)}  ${'Per year'.padStart(9)}  ${'Discounted'.padStart(10)}  Product`);
    for (const row of prices) {
        const source = row.transferId === null ? '' : `  (pickup #${row.transferId})`;
        console.log(
            `${row.date}  ${row.name.padEnd(14)}  ${row.pricePerPackage.padStart(9)} ${row.currency} / ${String(row.packageSize).padEnd(3)}` +
                `  ${kr(yearly(row)).padStart(9)}  ${kr(yearly(row) * share).padStart(10)}  ${row.product ?? ''}${source}`.trimEnd(),
        );
    }

    const medications = `${latest.size} medication${latest.size === 1 ? '' : 's'}`;
    console.log(`\nPer year at today's dose, latest price each, ${medications}: ${kr(total)}`);
    if (share < 1) {
        console.log(
            `With the ${HIGH_COST_CAP} kr high-cost cap you pay ${kr(HIGH_COST_CAP)}: ` +
                `${Math.round((1 - share) * 100)} % discount over the year`,
        );
    }
    return 0;
}

async function runPriceAdd(db: Db, [name, amount]: string[]): Promise<number> {
    const pricePerPackage = parseMoney('price', amount!);
    const date = values.date === undefined ? today() : parseDate('--date', values.date);
    const size = await inTransaction(db, dryRun, async (tx) => {
        const owner = await findUser(tx, values.user);
        const med = await findMedication(tx, owner, name!);
        const packageSize =
            values['package-size'] === undefined ? med.packageSize : parsePositiveInt('--package-size', values['package-size']);
        await recordPrice(tx, owner, med, { packageSize, pricePerPackage, product: values.product, date });
        return packageSize;
    });
    const product = values.product === undefined ? '' : ` (${values.product})`;
    console.log(`${mark} ${name}${product}: ${pricePerPackage} SEK per package of ${size} on ${date}`);
    return 0;
}

async function runRenew(db: Db, [name, tablets]: string[]): Promise<number> {
    if (values.expires === undefined) throw new Error('renew needs --expires');
    const input = {
        tablets: fromDecimal(parseTablets('tablets', tablets!)),
        date: values.date === undefined ? today() : parseDate('--date', values.date),
        expiresOn: parseDate('--expires', values.expires),
        packageSize:
            values['package-size'] === undefined ? undefined : parsePositiveInt('--package-size', values['package-size']),
        note: values.note,
    };
    await inTransaction(db, dryRun, async (tx) => {
        const owner = await findUser(tx, values.user);
        await recordRenew(tx, owner, await findMedication(tx, owner, name!), input);
    });
    console.log(`${mark} ${name}: ${tablets} on prescription from ${input.date}, expires ${input.expiresOn}`);
    return 0;
}

async function runCount(db: Db, [name, tier, tablets]: string[]): Promise<number> {
    const input = {
        tier: parseTier(tier!),
        tablets: fromDecimal(parseTablets('tablets', tablets!)),
        date: values.date === undefined ? today() : parseDate('--date', values.date),
    };
    const { result, where } = await inTransaction(db, dryRun, async (tx) => {
        const owner = await findUser(tx, values.user);
        const med = await findMedication(tx, owner, name!);
        const box = input.tier === 1 ? await findOrganizerFor(tx, owner, med, values.organizer) : undefined;
        const result = await recordCount(tx, owner, med, { ...input, organizerId: box?.id });
        if (values.drop && result.missing !== 0) {
            await recordDrop(tx, owner, med, {
                tier: input.tier,
                organizerId: box?.id,
                tablets: result.missing,
                date: input.date,
                note: 'Settles a count',
            });
        }
        return { result, where: box === undefined ? `tier ${input.tier}` : `tier 1 (${box.name})` };
    });
    const { calculated, missing } = result;
    const difference =
        missing === 0 ? 'matches' : `${formatTablets(Math.abs(missing))} ${missing > 0 ? 'missing' : 'extra'}`;
    const settled = values.drop && missing !== 0 ? ', dropped to match' : '';
    console.log(
        `${mark} ${name} ${where} on ${input.date}: counted ${formatTablets(input.tablets)}, ` +
            `calculated ${formatTablets(calculated)}: ${difference}${settled}`,
    );
    return missing !== 0 && !values.drop ? 1 : 0;
}

async function runDrop(db: Db, [name, tier, tablets]: string[]): Promise<number> {
    const input = {
        tier: parseTier(tier!),
        tablets: fromDecimal(parseTablets('tablets', tablets!, { signed: true })),
        date: values.date === undefined ? today() : parseDate('--date', values.date),
        note: values.note,
    };
    const box = await inTransaction(db, dryRun, async (tx) => {
        const owner = await findUser(tx, values.user);
        const med = await findMedication(tx, owner, name!);
        const organizer = input.tier === 1 ? await findOrganizerFor(tx, owner, med, values.organizer) : undefined;
        await recordDrop(tx, owner, med, { ...input, organizerId: organizer?.id });
        return organizer;
    });
    const amount = formatTablets(Math.abs(input.tablets));
    const what = input.tablets < 0 ? `${amount} found in` : `${amount} dropped from`;
    const where = box === undefined ? `tier ${input.tier}` : `tier 1 (${box.name})`;
    console.log(`${mark} ${name}: ${what} ${where} on ${input.date}`);
    return 0;
}
