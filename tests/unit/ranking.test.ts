import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  REACTION_WEIGHTS,
  computeAura,
  auraDelta,
  formatAura,
  trendingScore,
  EMPTY_COUNTS,
} from "@/lib/ranking/aura";
import { DEFAULT_RATING, expectedScore, nextRatings, replay, replayLadder, winRate } from "@/lib/ranking/elo";

describe("aura", () => {
  test("is the weighted sum of reactions", () => {
    assert.equal(computeAura({ BASED: 2, DEAD: 1 }), 2 * REACTION_WEIGHTS.BASED + REACTION_WEIGHTS.DEAD);
    assert.equal(computeAura(EMPTY_COUNTS), 0);
  });

  test("cringe subtracts", () => {
    assert.ok(REACTION_WEIGHTS.CRINGE < 0);
    assert.ok(computeAura({ CRINGE: 3 }) < 0);
  });

  test("a single reaction moves aura by exactly its weight, both ways", () => {
    for (const key of Object.keys(REACTION_WEIGHTS) as Array<keyof typeof REACTION_WEIGHTS>) {
      assert.equal(auraDelta(key, true), REACTION_WEIGHTS[key]);
      assert.equal(auraDelta(key, false), -REACTION_WEIGHTS[key]);
      assert.equal(computeAura({ [key]: 1 }), REACTION_WEIGHTS[key]);
    }
  });

  test("formats with a sign and thousands separators", () => {
    assert.equal(formatAura(1199), "+1,199");
    assert.equal(formatAura(-12), "-12");
    assert.equal(formatAura(0), "0");
  });

  test("trending decays with age", () => {
    const fresh = trendingScore(500, 1);
    const old = trendingScore(500, 240);
    assert.ok(fresh > old, "an older record with the same aura must rank lower");
    // A much louder old record can still outrank a quiet fresh one.
    assert.ok(trendingScore(5000, 48) > trendingScore(50, 1));
  });

  test("a just-filed record outranks the whole archive for a while", () => {
    // The bug this guards: the score used to be aura × decay, so a record
    // nobody had reacted to yet scored zero however fresh it was and sank
    // below everything — in the view the archive opens on.
    assert.ok(trendingScore(0, 0) > 0, "a filed record must score above nothing");
    assert.ok(
      trendingScore(0, 0) > trendingScore(87, 1342),
      "a record filed just now must outrank the archive's loudest September line",
    );
  });

  test("the credit decays too, so silence still sinks", () => {
    // It buys attention, not tenure: a record nobody ever reacted to must end
    // up below one people did react to.
    assert.ok(
      trendingScore(0, 405) < trendingScore(47, 21),
      "an unreacted record must fall behind a liked one",
    );
    assert.ok(
      trendingScore(0, 405) < trendingScore(0, 18),
      "between two unreacted records the newer one ranks higher",
    );
  });

  test("reacting to a record still beats being new", () => {
    // Five hours is roughly how long a brand-new record holds the top spot
    // against a strong one filed yesterday — long enough to be seen, short
    // enough that the archive is not reordered by filing alone.
    assert.ok(trendingScore(47, 21) > trendingScore(0, 6));
  });
});

describe("elo", () => {
  test("even match splits the expectation", () => {
    assert.equal(expectedScore(1500, 1500), 0.5);
  });

  test("beating a stronger opponent is worth more", () => {
    const upset = nextRatings(1400, 1600).delta;
    const expected = nextRatings(1600, 1400).delta;
    assert.ok(upset > expected, "the underdog should gain more");
  });

  test("ratings are zero-sum", () => {
    const { winnerRating, loserRating } = nextRatings(1500, 1500);
    assert.equal(winnerRating + loserRating, 3000);
  });

  test("replaying the journal reproduces ratings", () => {
    const ratings = replay([
      { winnerId: 1, loserId: 2 },
      { winnerId: 1, loserId: 2 },
    ]);
    assert.ok(ratings.get(1)! > DEFAULT_RATING);
    assert.ok(ratings.get(2)! < DEFAULT_RATING);
    assert.equal(ratings.get(1)! + ratings.get(2)!, 2 * DEFAULT_RATING);
  });

  test("win rate is null before any battle", () => {
    assert.equal(winRate(0, 0), null);
    assert.equal(winRate(3, 1), 0.75);
  });
});

describe("replaying the ladder", () => {
  const journal = [
    { winnerId: 1, loserId: 2 },
    { winnerId: 1, loserId: 3 },
    { winnerId: 3, loserId: 2 },
  ];

  test("rebuilds ratings and the win columns together", () => {
    const ladder = replayLadder(journal);
    assert.equal(ladder.get(1)?.wins, 2);
    assert.equal(ladder.get(1)?.losses, 0);
    assert.equal(ladder.get(2)?.wins, 0);
    assert.equal(ladder.get(2)?.losses, 2);
    assert.equal(ladder.get(3)?.wins, 1);
    assert.equal(ladder.get(3)?.losses, 1);
    assert.ok(ladder.get(1)!.rating > DEFAULT_RATING);
    assert.ok(ladder.get(2)!.rating < DEFAULT_RATING);
  });

  test("agrees with the ratings-only replay it replaced", () => {
    const ladder = replayLadder(journal);
    for (const [id, rating] of replay(journal)) {
      assert.equal(ladder.get(id)?.rating, rating);
    }
  });

  test("a removed verdict leaves no trace — which is what the repair relies on", () => {
    // The whole point of keeping the journal: drop a result and the ladder is
    // exactly what it would have been had that result never been cast.
    const without = replayLadder([journal[0]!, journal[2]!]);
    const fresh = replayLadder([{ winnerId: 1, loserId: 2 }, { winnerId: 3, loserId: 2 }]);
    for (const [id, entry] of fresh) {
      assert.deepEqual(without.get(id), entry);
    }
  });
});
