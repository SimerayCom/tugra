import { takePart } from "../testing/part";

// The cases are in testing/host-files-script.cases.ts; each part runs every fourth of them.
takePart();
require("./testing/host-files-script.cases");
