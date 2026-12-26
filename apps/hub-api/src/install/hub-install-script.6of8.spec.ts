import { takePart } from "../testing/part";

// The cases are in testing/hub-install-script.cases.ts; each part runs every eighth of them.
takePart();
require("./testing/hub-install-script.cases");
