import apps from "./apps.json";
import attention from "./attention.json";
import backupHealth from "./backupHealth.json";
import clusters from "./clusters.json";
import common from "./common.json";
import databases from "./databases.json";
import domains from "./domains.json";
import imageScan from "./imageScan.json";
import importNs from "./import.json";
import inFlight from "./inFlight.json";
import instanceUpdate from "./instanceUpdate.json";
import monitors from "./monitors.json";
import observe from "./observe.json";
import restoreTests from "./restoreTests.json";
import screenStates from "./screenStates.json";
import servers from "./servers.json";
import settings from "./settings.json";
import sshKex from "./sshKex.json";
import statusPage from "./statusPage.json";

// Written by scripts/i18n.mjs. A file or a text that is missing here is shown in English.
const messages = { apps, attention, backupHealth, clusters, common, databases, domains, imageScan, import: importNs, inFlight, instanceUpdate, monitors, observe, restoreTests, screenStates, servers, settings, sshKex, statusPage };

export default messages;
