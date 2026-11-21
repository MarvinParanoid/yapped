import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_TEAM_ID as TEAM, makeQuotedYapper, makeUser, makeYap, prisma, resetDatabase } from "./setup";
import {
  createYap,
  acknowledgeYap,
  disputeYap,
  listYaps,
  countYaps,
  refreshAura,
  setWitnessStance,
  softDeleteYap,
  editYap,
  toggleReaction,
  TRENDING_WINDOW,
} from "@/lib/services/yaps";
import { computeAura, REACTION_WEIGHTS } from "@/lib/ranking/aura";
import { parseSearch } from "@/lib/search";

before(async () => {
  await resetDatabase();
});

after(async () => {
  await prisma.$disconnect();
});

describe("witness rules", () => {
  test("the author cannot corroborate their own statement", async () => {
    const author = await makeUser("Author");
    const yap = await makeYap({ authorId: author.id });
    await assert.rejects(
      () => setWitnessStance(yap.id, TEAM, author.id, "PRESENT"),
      /AUTHOR_CANNOT_WITNESS/,
    );
    const fresh = await prisma.yap.findUniqueOrThrow({ where: { id: yap.id } });
    assert.equal(fresh.witnessCount, 0);
    assert.equal(fresh.verification, "UNVERIFIED");
  });

  test("three independent witnesses certify a record", async () => {
    const author = await makeUser();
    const yap = await makeYap({ authorId: author.id });
    const rungs: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const witness = await makeUser();
      const state = await setWitnessStance(yap.id, TEAM, witness.id, "PRESENT");
      rungs.push(state.verification);
    }
    assert.deepEqual(rungs, ["WITNESSED", "CONFIRMED", "CERTIFIED"]);
  });

  test("a witness holds one position and can switch or withdraw it", async () => {
    const author = await makeUser();
    const witness = await makeUser();
    const yap = await makeYap({ authorId: author.id });

    let state = await setWitnessStance(yap.id, TEAM, witness.id, "PRESENT");
    assert.equal(state.witnessCount, 1);
    state = await setWitnessStance(yap.id, TEAM, witness.id, "DENIED");
    assert.equal(state.witnessCount, 0, "switching sides must not count twice");
    assert.equal(state.denialCount, 1);
    state = await setWitnessStance(yap.id, TEAM, witness.id, "DENIED");
    assert.equal(state.denialCount, 0, "pressing again withdraws");
    assert.equal(await prisma.witness.count({ where: { yapId: yap.id } }), 0);
  });

  test("acknowledgement never moves the ladder", async () => {
    const author = await makeUser();
    const yap = await makeYap({ authorId: author.id });
    const witness = await makeUser();
    await setWitnessStance(yap.id, TEAM, witness.id, "PRESENT");

    await acknowledgeYap(yap.id, TEAM, author.id);
    const fresh = await prisma.yap.findUniqueOrThrow({ where: { id: yap.id } });
    assert.equal(fresh.verification, "WITNESSED", "owning up is not corroboration");
    assert.equal(fresh.witnessCount, 1);
    assert.ok(fresh.acknowledgedAt);
  });
});

describe("the author's own position", () => {
  test("acknowledging and disputing are mutually exclusive", async () => {
    const author = await makeUser();
    const yap = await makeYap({ authorId: author.id });

    await acknowledgeYap(yap.id, TEAM, author.id);
    await disputeYap(yap.id, TEAM, author.id, "I never said that.");
    let fresh = await prisma.yap.findUniqueOrThrow({ where: { id: yap.id } });
    assert.equal(fresh.acknowledgedAt, null, "a dispute withdraws an acknowledgement");
    assert.ok(fresh.disputedAt);
    assert.equal(fresh.disputeStatement, "I never said that.");

    await acknowledgeYap(yap.id, TEAM, author.id);
    fresh = await prisma.yap.findUniqueOrThrow({ where: { id: yap.id } });
    assert.equal(fresh.disputedAt, null, "owning up withdraws a dispute");
    assert.equal(fresh.disputeStatement, null);
  });

  test("only the author may take a position", async () => {
    const author = await makeUser();
    const stranger = await makeUser();
    const yap = await makeYap({ authorId: author.id });
    assert.equal((await acknowledgeYap(yap.id, TEAM, stranger.id)).ok, false);
    assert.equal((await disputeYap(yap.id, TEAM, stranger.id, "nope")).ok, false);
  });

  test("filing your own quote acknowledges it", async () => {
    const author = await makeUser();
    const id = await createYap({
      teamId: TEAM,
      text: "Я сам это записал.",
      authorId: author.id,
      submittedById: author.id,
      saidAt: new Date(),
    });
    const mine = await prisma.yap.findUniqueOrThrow({ where: { id } });
    assert.ok(mine.acknowledgedAt);

    const other = await makeUser();
    const id2 = await createYap({
      teamId: TEAM,
      text: "Это записал кто-то другой.",
      authorId: author.id,
      submittedById: other.id,
      saidAt: new Date(),
    });
    assert.equal((await prisma.yap.findUniqueOrThrow({ where: { id: id2 } })).acknowledgedAt, null);
  });
});

describe("aura", () => {
  test("the author cannot score their own statement", async () => {
    const author = await makeUser("Author");
    const reader = await makeUser("Reader");
    const yap = await makeYap({ authorId: author.id });

    // The archive already refused to let them witness it. Letting them add to
    // its aura anyway was the same rule enforced in one place and not the
    // other — a reader found the gap by using the thing for a day.
    await assert.rejects(
      () => toggleReaction(yap.id, TEAM, author.id, "BASED"),
      /AUTHOR_CANNOT_REACT/,
    );
    const untouched = await prisma.yap.findUniqueOrThrow({ where: { id: yap.id } });
    assert.equal(untouched.aura, 0);
    assert.equal(untouched.reactionCount, 0);

    // Everyone else still may, and acknowledging still moves nothing.
    await toggleReaction(yap.id, TEAM, reader.id, "BASED");
    await acknowledgeYap(yap.id, TEAM, author.id);
    const after = await prisma.yap.findUniqueOrThrow({ where: { id: yap.id } });
    assert.equal(after.aura, REACTION_WEIGHTS.BASED);
    assert.ok(after.acknowledgedAt, "I SAID THAT is the author's channel, and it costs nothing");
  });

  test("a reaction round-trips exactly", async () => {
    const author = await makeUser();
    const reader = await makeUser();
    const yap = await makeYap({ authorId: author.id });

    const on = await toggleReaction(yap.id, TEAM, reader.id, "BASED");
    assert.equal(on.added, true);
    assert.equal(on.aura, REACTION_WEIGHTS.BASED);

    const off = await toggleReaction(yap.id, TEAM, reader.id, "BASED");
    assert.equal(off.added, false);
    assert.equal(off.aura, 0);
    assert.equal(await prisma.reaction.count({ where: { yapId: yap.id } }), 0);
  });

  test("one person cannot stack the same reaction", async () => {
    const author = await makeUser();
    const reader = await makeUser();
    const yap = await makeYap({ authorId: author.id });
    await toggleReaction(yap.id, TEAM, reader.id, "DEAD");
    await toggleReaction(yap.id, TEAM, reader.id, "DEAD");
    await toggleReaction(yap.id, TEAM, reader.id, "DEAD");
    const fresh = await prisma.yap.findUniqueOrThrow({ where: { id: yap.id } });
    assert.equal(fresh.reactionCount, 1);
  });

  test("the cached total matches the formula", async () => {
    const author = await makeUser();
    const yap = await makeYap({ authorId: author.id });
    const counts = { BASED: 3, DEAD: 2, REAL: 1, CRINGE: 2, STONE: 1 } as const;
    for (const [type, n] of Object.entries(counts)) {
      for (let i = 0; i < n; i += 1) {
        const reader = await makeUser();
        await toggleReaction(yap.id, TEAM, reader.id, type as "BASED");
      }
    }
    const { aura } = await refreshAura(yap.id);
    assert.equal(aura, computeAura(counts));
  });
});

describe("listing", () => {
  test("pagination covers everything exactly once", async () => {
    await resetDatabase();
    const author = await makeUser();
    for (let i = 0; i < 12; i += 1) {
      await makeYap({ authorId: author.id, saidAt: new Date(Date.now() - i * 86_400_000) });
    }

    const total = await countYaps({ teamId: TEAM, sort: "fresh" });
    assert.equal(total, 12);

    const first = await listYaps({ teamId: TEAM, sort: "fresh", take: 5, skip: 0 });
    const second = await listYaps({ teamId: TEAM, sort: "fresh", take: 5, skip: 5 });
    const third = await listYaps({ teamId: TEAM, sort: "fresh", take: 5, skip: 10 });
    assert.deepEqual([first.length, second.length, third.length], [5, 5, 2]);

    const seen = [...first, ...second, ...third].map((y) => y.id);
    assert.equal(new Set(seen).size, 12, "no record appears on two pages");
  });

  test("soft-deleted records leave the archive", async () => {
    await resetDatabase();
    const author = await makeUser();
    const filer = await makeUser();
    const yap = await makeYap({ authorId: author.id, submittedById: filer.id });
    assert.equal(await countYaps({ teamId: TEAM }), 1);
    assert.equal(await softDeleteYap(yap.id, TEAM, filer.id), true);
    assert.equal(await countYaps({ teamId: TEAM }), 0);
  });

  test("only the filer or an admin may remove a record", async () => {
    await resetDatabase();
    const author = await makeUser();
    const filer = await makeUser();
    const stranger = await makeUser();
    const yap = await makeYap({ authorId: author.id, submittedById: filer.id });
    assert.equal(await softDeleteYap(yap.id, TEAM, stranger.id), false);
    assert.equal(await countYaps({ teamId: TEAM }), 1);
  });

  test("search qualifiers reach the database", async () => {
    await resetDatabase();
    const anna = await makeUser("Anna");
    const misha = await makeUser("Misha");
    await makeYap({ authorId: anna.id, text: "Плесень хайпует.", lore: "why" });
    await makeYap({ authorId: anna.id, text: "Рот ставлю." });
    await makeYap({ authorId: misha.id, text: "Интернет вывезет." });

    assert.equal(await countYaps({ teamId: TEAM, filter: parseSearch("from:anna") }), 2);
    assert.equal(await countYaps({ teamId: TEAM, filter: parseSearch("from:misha") }), 1);
    assert.equal(await countYaps({ teamId: TEAM, filter: parseSearch("has:lore") }), 1);
    assert.equal(await countYaps({ teamId: TEAM, filter: parseSearch("плесень") }), 1);
    assert.equal(await countYaps({ teamId: TEAM, filter: parseSearch("ПЛЕСЕНЬ") }), 1, "search is case-insensitive");
    assert.equal(await countYaps({ teamId: TEAM, filter: parseSearch("from:anna has:lore") }), 1);
    assert.equal(await countYaps({ teamId: TEAM, filter: parseSearch("status:certified") }), 0);
  });
});

describe("the default view keeps everything", () => {
  test("trending ranks an old record low, it does not drop it", async () => {
    await resetDatabase();
    const author = await makeUser("Founder");

    // Old in both senses: said long ago and filed long ago. Trending decays by
    // when a record was *filed*, so a two-year-old quote entered today is new
    // to the archive and ranks accordingly.
    const ancient = await makeYap({
      authorId: author.id,
      text: "Раньше мы такого не записывали.",
      saidAt: new Date(Date.now() - 400 * 86_400_000),
      aura: 60,
    });
    await prisma.yap.update({
      where: { id: ancient.id },
      data: { createdAt: new Date(Date.now() - 400 * 86_400_000) },
    });

    const today = await makeYap({ authorId: author.id, text: "Свежее.", aura: 10 });

    // The window used to cut anything said more than sixty days ago, which
    // quietly removed the archive's founding records from its own front page.
    const ids = (await listYaps({ teamId: TEAM, sort: "trending" })).map((yap) => yap.id);
    assert.ok(ids.includes(ancient.id), "an old record must stay reachable from the default view");
    assert.deepEqual(ids, [today.id, ancient.id], "decay ranks it last rather than hiding it");
  });

  test("a quote said years ago but filed today is not old news", async () => {
    await resetDatabase();
    const author = await makeUser("Archivist");
    const dugUp = await makeYap({
      authorId: author.id,
      saidAt: new Date(Date.now() - 900 * 86_400_000),
      aura: 40,
    });

    const ids = (await listYaps({ teamId: TEAM, sort: "trending" })).map((yap) => yap.id);
    assert.deepEqual(ids, [dugUp.id], "filed today, so it belongs on the front page today");
  });

  test("a record filed a minute ago is on top, not at the bottom", async () => {
    await resetDatabase();
    const author = await makeUser("Founder");
    const newcomer = await makeUser("Newcomer");

    // An archive with a history: everything here has been reacted to.
    const hours = async (text: string, ageHours: number, aura: number) => {
      const yap = await makeYap({
        authorId: author.id,
        text,
        aura,
        saidAt: new Date(Date.now() - ageHours * 3_600_000),
      });
      await prisma.yap.update({
        where: { id: yap.id },
        data: { createdAt: new Date(Date.now() - ageHours * 3_600_000) },
      });
      return yap;
    };
    const september = await hours("Сентябрьская классика.", 1342, 87);
    const yesterday = await hours("Вчерашняя.", 21, 47);
    const forgotten = await hours("На неё никто не отреагировал.", 405, 0);

    // And now somebody files one. It cannot have reactions yet: it has existed
    // for a minute. The score used to be aura × decay, so this scored zero and
    // landed below every record above — in the view the archive opens on,
    // where nobody would see it, so nobody would react to it, so it would
    // stay at zero. The bug held its own door shut.
    const justFiled = await makeYap({ authorId: newcomer.id, text: "Только что внесено." });

    const ids = (await listYaps({ teamId: TEAM, sort: "trending" })).map((yap) => yap.id);
    assert.equal(ids[0], justFiled.id, "a record filed just now opens the default view");
    assert.deepEqual(
      ids,
      [justFiled.id, yesterday.id, september.id, forgotten.id],
      "the credit buys attention, not tenure: silence still sinks",
    );
  });
});

describe("correcting a misquote", () => {
  test("changes the words and nothing the record has earned", async () => {
    await resetDatabase();
    const author = await makeUser("Author");
    const filer = await makeUser("Filer");
    const witness = await makeUser("Witness");
    const reader = await makeUser("Reader");

    const yap = await makeYap({ text: "Рот стовлю.", authorId: author.id, submittedById: filer.id });
    await toggleReaction(yap.id, TEAM, reader.id, "BASED");
    await setWitnessStance(yap.id, TEAM, witness.id, "PRESENT");
    await acknowledgeYap(yap.id, TEAM, author.id);

    const before = await prisma.yap.findUniqueOrThrow({ where: { id: yap.id } });
    assert.equal((await editYap(yap.id, TEAM, filer.id, { text: "Рот ставлю.", lore: "опечатка" })).ok, true);

    const after = await prisma.yap.findUniqueOrThrow({ where: { id: yap.id } });
    assert.equal(after.text, "Рот ставлю.");
    assert.equal(after.lore, "опечатка");
    // A typo fixed is not a different statement: everyone who went on the
    // record did so about these words.
    assert.equal(after.aura, before.aura);
    assert.equal(after.witnessCount, before.witnessCount);
    assert.equal(after.verification, before.verification);
    assert.ok(after.acknowledgedAt);
  });

  test("a stranger cannot rewrite someone else's filing", async () => {
    await resetDatabase();
    const author = await makeUser("Author");
    const filer = await makeUser("Filer");
    const stranger = await makeUser("Stranger");
    const yap = await makeYap({ text: "Как было.", authorId: author.id, submittedById: filer.id });

    assert.equal((await editYap(yap.id, TEAM, stranger.id, { text: "Как не было.", lore: null })).ok, false);
    assert.equal((await prisma.yap.findUniqueOrThrow({ where: { id: yap.id } })).text, "Как было.");
  });

  test("the same length rules as filing it in the first place", async () => {
    await resetDatabase();
    const author = await makeUser("Author");
    const yap = await makeYap({ text: "Как было.", authorId: author.id, submittedById: author.id });

    assert.equal((await editYap(yap.id, TEAM, author.id, { text: "я", lore: null })).ok, false);
    assert.equal((await editYap(yap.id, TEAM, author.id, { text: "я".repeat(401), lore: null })).ok, false);
    assert.equal((await prisma.yap.findUniqueOrThrow({ where: { id: yap.id } })).text, "Как было.");
  });

  test("a redacted record is not quietly edited back into shape", async () => {
    await resetDatabase();
    const author = await makeUser("Author");
    const yap = await makeYap({ authorId: author.id, submittedById: author.id });
    await softDeleteYap(yap.id, TEAM, author.id);

    assert.equal((await editYap(yap.id, TEAM, author.id, { text: "Новое.", lore: null })).ok, false);
  });
});

/**
 * Filing somebody else's line is itself testimony: you heard it.
 *
 * The team's reasoning, and it is hard to argue with — how would you file a
 * quote you were not there for? The cost is that a record no longer starts at
 * UNVERIFIED, so the ladder now measures "how many people beyond the one who
 * wrote it down", which is what it was always trying to mean.
 */
describe("whoever files a record witnessed it", () => {
  test("filing someone else's words puts you on the record as a witness", async () => {
    await resetDatabase();
    const author = await makeUser("Author");
    const archivist = await makeUser("Archivist");

    const id = await createYap({
      teamId: TEAM,
      text: "Рот ставлю.",
      authorId: author.id,
      submittedById: archivist.id,
      saidAt: new Date(),
    });

    const yap = await prisma.yap.findUniqueOrThrow({
      where: { id },
      include: { witnesses: true },
    });
    assert.equal(yap.witnesses.length, 1);
    assert.equal(yap.witnesses[0]?.userId, archivist.id);
    assert.equal(yap.witnesses[0]?.stance, "PRESENT");
    assert.equal(yap.witnessCount, 1, "the cached count moves with it");
    assert.equal(yap.verification, "WITNESSED");
  });

  test("filing your own words does not make you your own witness", async () => {
    await resetDatabase();
    const author = await makeUser("Author");

    const id = await createYap({
      teamId: TEAM,
      text: "Я это сказал.",
      authorId: author.id,
      submittedById: author.id,
      saidAt: new Date(),
    });

    const yap = await prisma.yap.findUniqueOrThrow({
      where: { id },
      include: { witnesses: true },
    });
    assert.equal(yap.witnesses.length, 0, "an author corroborating themselves is not corroboration");
    assert.equal(yap.verification, "UNVERIFIED");
    assert.ok(yap.acknowledgedAt, "it is an acknowledgement instead");
  });
});

/**
 * The pager must not offer a page that cannot exist.
 *
 * Trending ranks a window of records in memory, because the decay expression
 * is not something Prisma can order by, and then slices that ranking. The
 * count behind the pager used to count the whole archive, so a feed with more
 * records than the window advertised pages that were always empty.
 */
describe("trending pages through exactly what it ranked", () => {
  test("the count never promises more than the window holds", async () => {
    await resetDatabase();
    const author = await makeUser("Author");
    for (let i = 0; i < 5; i += 1) await makeYap({ authorId: author.id, aura: 10 });

    const options = { teamId: TEAM, sort: "trending" as const };
    const counted = await countYaps(options);
    assert.equal(counted, 5, "a small archive counts normally");
    assert.ok(counted <= TRENDING_WINDOW);

    // Every page the count promises returns something.
    const page = await listYaps({ ...options, take: 20, skip: 0 });
    assert.equal(page.length, 5);
    assert.equal(
      (await listYaps({ ...options, take: 20, skip: counted })).length,
      0,
      "and the page past the end is the only empty one",
    );
  });

  test("fresh and top still count the whole archive", async () => {
    const fresh = await countYaps({ teamId: TEAM, sort: "fresh" });
    assert.equal(fresh, 5, "only trending is windowed");
  });
});

/**
 * One definition of "contested", asked by everything.
 *
 * The rule is in lib/verification.ts and weighs denials against twice their own
 * number, which a Prisma filter cannot express — so search asked a cheaper
 * question and returned records every rendered surface called uncontested. The
 * answer is now stored beside the counts it comes from.
 */
describe("search agrees with the cards about what is contested", () => {
  test("two denials against plenty of witnesses is not a dispute, anywhere", async () => {
    await resetDatabase();
    const author = await makeQuotedYapper("Author");
    const yap = await makeYap({ authorId: author.id });

    // Six confirm, two deny: outnumbered, so not contested.
    for (let i = 0; i < 6; i += 1) {
      const w = await makeUser(`Witness ${i}`);
      await setWitnessStance(yap.id, TEAM, w.id, "PRESENT");
    }
    for (let i = 0; i < 2; i += 1) {
      const d = await makeUser(`Denier ${i}`);
      await setWitnessStance(yap.id, TEAM, d.id, "DENIED");
    }

    const stored = await prisma.yap.findUniqueOrThrow({ where: { id: yap.id } });
    assert.equal(stored.contested, false);
    assert.equal(
      await countYaps({ teamId: TEAM, filter: parseSearch("has:dispute") }),
      0,
      "search used to return this one on the denial count alone",
    );
  });

  test("denials that hold their own against the witnesses are", async () => {
    await resetDatabase();
    const author = await makeQuotedYapper("Author");
    const yap = await makeYap({ authorId: author.id });

    const present = await makeUser("Present");
    await setWitnessStance(yap.id, TEAM, present.id, "PRESENT");
    for (let i = 0; i < 2; i += 1) {
      const d = await makeUser(`Denier ${i}`);
      await setWitnessStance(yap.id, TEAM, d.id, "DENIED");
    }

    assert.equal((await prisma.yap.findUniqueOrThrow({ where: { id: yap.id } })).contested, true);
    assert.equal(await countYaps({ teamId: TEAM, filter: parseSearch("has:dispute") }), 1);
  });
});

/**
 * A misquote is the quoted person's to correct.
 *
 * Editing changes the words and the lore and nothing else — aura, witnesses and
 * the author's own position all stay — so the author fixing what they actually
 * said is a correction, not a rewrite of the ledger.
 */
describe("the person quoted may correct the quote", () => {
  test("the author can edit a record somebody else filed", async () => {
    await resetDatabase();
    const author = await makeUser("Author");
    const archivist = await makeUser("Archivist");
    const id = await createYap({
      teamId: TEAM,
      text: "Рот ставлу.",
      authorId: author.id,
      submittedById: archivist.id,
      saidAt: new Date(),
    });

    assert.equal(
      (await editYap(id, TEAM, author.id, { text: "Рот ставлю.", lore: null })).ok,
      true,
    );
    assert.equal(
      (await prisma.yap.findUniqueOrThrow({ where: { id } })).text,
      "Рот ставлю.",
    );
  });

  test("a bystander still cannot", async () => {
    const stranger = await makeUser("Stranger");
    const yap = await prisma.yap.findFirstOrThrow({ where: { teamId: TEAM } });
    assert.equal(
      (await editYap(yap.id, TEAM, stranger.id, { text: "Я этого не говорил.", lore: null })).ok,
      false,
    );
  });

  test("and editing is not redacting — the author cannot remove it", async () => {
    const yap = await prisma.yap.findFirstOrThrow({ where: { teamId: TEAM } });
    const author = await prisma.user.findFirstOrThrow({ where: { displayName: "Author" } });
    assert.equal(
      await softDeleteYap(yap.id, TEAM, author.id),
      false,
      "the archive is what was said, not what its author would prefer",
    );
  });
});
