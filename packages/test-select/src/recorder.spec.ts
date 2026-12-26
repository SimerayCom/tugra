import { searched } from "./recorder";

/** Which folder counts as read, for a command started in /p/app. */
const of = (line: string): string | null => {
  const [program, ...args] = line.split(" ");
  return searched(program, args, "/p/app");
};

describe("searched", () => {
  it.each([
    ["git status", "/p/app"],
    ["git -c user.name=t -C /tmp/x commit -m one", "/tmp/x"],
    ["git init -q -b main /tmp/x", null],
    ["git --version", null],
    ["pnpm test", "/p/app"],
    ["docker compose version", null],
    ["docker compose --env-file /tmp/e -f /p/deploy/c.yml --profile updater config --format json", null],
    ["docker compose -p x -f /p/deploy/c.yml up -d", "/p/app"],
    ["docker compose -f /p/deploy/c.yml --project-name x build", "/p/app"],
    ["docker compose ps", "/p/app"],
    ["docker compose", "/p/app"],
    ["docker build -t x .", "/p/app"],
    ["docker image build .", "/p/app"],
    ["docker image inspect redis:7", null],
    ["docker run --rm -v /p/app/x:/w alpine true", null],
    ["tar -C /tmp/src -cf - .", "/tmp/src"],
    ["tar -C sub -cf - .", "/p/app/sub"],
    ["find .", "/p/app"],
    ["sleep 2", null],
  ])("%s -> %s", (line, folder) => expect(of(line)).toBe(folder));
});
