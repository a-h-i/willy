import { describe, expect, test } from "bun:test";
import { refreshQueue } from "../src/live/background/queue";

function queue() {
  const clock = { at: 1_000_000 };
  return { clock, q: refreshQueue({ now: () => clock.at }) };
}

describe("refresh queue", () => {
  test("requests for one subject merge and keep their place", () => {
    const { q } = queue();
    q.add("lead.a", []);
    q.add("leadLog.a", ["e1"]);
    q.add("lead.b", []);
    q.add("leadLog.a", ["e2", "e1"]);
    expect(q.size()).toBe(3);
    expect(q.next()).toEqual({ subject: "lead.a", itemIds: [] });
    expect(q.next()).toEqual({ subject: "leadLog.a", itemIds: ["e1", "e2"] });
    expect(q.next()).toEqual({ subject: "lead.b", itemIds: [] });
    expect(q.next()).toBeNull();
  });

  test("a thousand requests for 50 companies queue 50 lead subjects", () => {
    const { q } = queue();
    for (let i = 0; i < 1000; i++) q.add(`lead.company-${i % 50}`, []);
    expect(q.size()).toBe(50);
  });

  test("card requests merge into one leads entry with every company", () => {
    const { q } = queue();
    q.add("card.a", []);
    q.add("lead.a", []);
    q.add("card.b", []);
    q.add("card.a", []);
    expect(q.size()).toBe(2);
    expect(q.next()).toEqual({ subject: "leads", itemIds: ["a", "b"] });
    expect(q.next()).toEqual({ subject: "lead.a", itemIds: [] });
  });

  test("a System subject waits 2 seconds after its last build", () => {
    const { q, clock } = queue();
    q.add("queue", []);
    expect(q.next()).toEqual({ subject: "queue", itemIds: [] });
    clock.at += 500;
    q.add("queue", []);
    expect(q.next()).toBeNull();
    expect(q.size()).toBe(1);
    expect(q.waitMs()).toBe(1500);
    clock.at += 1500;
    expect(q.waitMs()).toBe(0);
    expect(q.next()).toEqual({ subject: "queue", itemIds: [] });
  });

  test("issues expand to open and resolved, each throttled", () => {
    const { q, clock } = queue();
    q.add("issues", []);
    expect(q.next()?.subject).toBe("issues.open");
    expect(q.next()?.subject).toBe("issues.resolved");
    q.add("issues", []);
    expect(q.next()).toBeNull();
    clock.at += 2000;
    expect(q.next()?.subject).toBe("issues.open");
  });

  test("card requests arriving during a build of leads wait 2 seconds and merge", () => {
    const { q, clock } = queue();
    q.add("card.a", []);
    expect(q.next()).toEqual({ subject: "leads", itemIds: ["a"] });
    clock.at += 100;
    q.add("card.b", []);
    clock.at += 100;
    q.add("card.c", []);
    expect(q.next()).toBeNull();
    clock.at += 1800;
    expect(q.next()).toEqual({ subject: "leads", itemIds: ["b", "c"] });
  });

  test("a waiting System subject does not hold back the ones behind it", () => {
    const { q } = queue();
    q.add("queue", []);
    q.next();
    q.add("queue", []);
    q.add("lead.a", []);
    expect(q.next()).toEqual({ subject: "lead.a", itemIds: [] });
    expect(q.waitMs()).toBe(2000);
  });

  test("lead subjects are never throttled", () => {
    const { q } = queue();
    for (let i = 0; i < 3; i++) {
      q.add("lead.a", []);
      q.add("leadLog.a", ["e"]);
      expect(q.next()?.subject).toBe("lead.a");
      expect(q.next()?.subject).toBe("leadLog.a");
    }
    expect(q.waitMs()).toBeNull();
  });
});
