import appErrors from "./appErrors.json";
import apps from "./apps.json";
import attention from "./attention.json";
import audit from "./audit.json";
import backupHealth from "./backupHealth.json";
import clusters from "./clusters.json";
import common from "./common.json";
import databases from "./databases.json";
import deployGate from "./deployGate.json";
import domains from "./domains.json";
import imageScan from "./imageScan.json";
import importNs from "./import.json";
import inFlight from "./inFlight.json";
import instanceUpdate from "./instanceUpdate.json";
import migrationRun from "./migrationRun.json";
import monitors from "./monitors.json";
import nav from "./nav.json";
import notifications from "./notifications.json";
import objectMigration from "./objectMigration.json";
import observe from "./observe.json";
import platformFile from "./platformFile.json";
import progressRun from "./progressRun.json";
import projectFile from "./projectFile.json";
import projects from "./projects.json";
import restoreTests from "./restoreTests.json";
import rollouts from "./rollouts.json";
import screenStates from "./screenStates.json";
import servers from "./servers.json";
import settings from "./settings.json";
import shared from "./shared.json";
import sshKex from "./sshKex.json";
import statusPage from "./statusPage.json";
import testRuns from "./testRuns.json";

// Written by scripts/i18n.mjs. A file or a text that is missing here is shown in English.
const messages = { appErrors, apps, attention, audit, backupHealth, clusters, common, databases, deployGate, domains, imageScan, import: importNs, inFlight, instanceUpdate, migrationRun, monitors, nav, notifications, objectMigration, observe, platformFile, progressRun, projectFile, projects, restoreTests, rollouts, screenStates, servers, settings, shared, sshKex, statusPage, testRuns };

export default messages;
