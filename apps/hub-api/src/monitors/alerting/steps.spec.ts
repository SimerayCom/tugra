import { dueSteps } from "./steps";

const at = (min: number) => new Date(min * 60_000);
const steps = [{ channelId: "lead", afterMin: 10 }, { channelId: "boss", afterMin: 30 }];

describe("whom an outage nobody took is told next", () => {
  it("each step once, at its minute, and when to look again", () => {
    expect(dueSteps(steps, [], at(0), at(9.9))).toEqual({ due: [], nextAt: at(10) });
    expect(dueSteps(steps, [], at(0), at(10))).toEqual({ due: ["lead"], nextAt: at(30) });
    expect(dueSteps(steps, ["lead"], at(0), at(30))).toEqual({ due: ["boss"], nextAt: null });
    expect(dueSteps(steps, ["lead", "boss"], at(0), at(99))).toEqual({ due: [], nextAt: null });
  });
  it("after a long pause everything that is overdue goes at once", () => expect(dueSteps(steps, [], at(0), at(500)).due).toEqual(["lead", "boss"]));
  it("nothing before the outage itself was announced", () => expect(dueSteps(steps, [], null, at(500))).toEqual({ due: [], nextAt: null }));
});
