import { Command } from "commander";

// Every command file on one program, as the installed `tugra` does it: each file's own spec cannot see a clash between two of them.
describe("the tugra program", () => {
  it("starts with all its commands", () => {
    const parse = jest.spyOn(Command.prototype, "parseAsync").mockImplementation(function (this: Command) {
      return Promise.resolve(this);
    });
    jest.isolateModules(() => {
      jest.doMock("commander", () => ({ Command }));
      require("./index");
    });
    const program = parse.mock.contexts[0] as Command;
    expect(program.commands.map((c) => c.name())).toEqual(expect.arrayContaining(["login", "servers", "apps", "test", "fleet"]));
    const servers = program.commands.find((c) => c.name() === "servers")!;
    expect(servers.aliases()).toEqual(["server"]);
    expect(servers.commands.map((c) => c.name())).toEqual(expect.arrayContaining(["reboot", "oob-status"]));
  });
});
