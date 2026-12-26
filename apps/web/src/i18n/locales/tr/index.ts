import apps from "./apps.json";
import attention from "./attention.json";
import backupHealth from "./backupHealth.json";
import common from "./common.json";
import databases from "./databases.json";
import domains from "./domains.json";
import importNs from "./import.json";
import inFlight from "./inFlight.json";
import instanceUpdate from "./instanceUpdate.json";
import monitors from "./monitors.json";
import restoreTests from "./restoreTests.json";
import screenStates from "./screenStates.json";
import servers from "./servers.json";
import settings from "./settings.json";
import statusPage from "./statusPage.json";

// Written by scripts/i18n.mjs. A file or a text that is missing here is shown in English.
const messages = { apps, attention, backupHealth, common, databases, domains, import: importNs, inFlight, instanceUpdate, monitors, restoreTests, screenStates, servers, settings, statusPage };

export default messages;
