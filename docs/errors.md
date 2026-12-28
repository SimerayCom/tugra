# Errors: what goes wrong in your apps, grouped

Tugra puts the same error of an app into one entry, however often it happens. The entry says how often on which day, in which release it was seen first and last, and whether it is open, resolved or ignored. Nothing is sent to a service of ours.

In the panel, open **Errors** in the *Monitor* group. Each entry has its stack trace, the days it happened on, and the release and deployment it came with. Once there is a source, *Sources* on that page shows where errors come from and whether each source works. You need the permission to change app settings, because a stack trace can show how an app works inside.

## Where errors come from

### An app that uses OpenTelemetry

When [Observe](observe.md) is on for an app, there is nothing more to set up. Tugra finds errors in what the app already sends:

- log records with `exception.type`, `exception.message` or `exception.stacktrace`, unless their level is lower than error;
- events of a span with the same attributes, which is the older form. When an SDK sends both, the error counts once.

One request that meets the same error several times on its way counts it once. An error without a trace is told apart by its time.

To know in which release an error began, set these resource attributes, for example in `OTEL_RESOURCE_ATTRIBUTES`:

| Attribute | Used for |
| --- | --- |
| `service.version` | the release |
| `vcs.ref.head.revision` | the commit. When Tugra deployed it, the error links to that deployment. |
| `deployment.environment.name` | shown with each example |

Without them Tugra says that the release is unknown. It never guesses one.

### A mobile app with Firebase Crashlytics

Tugra can read the crashes, freezes (ANR) and non-fatal errors that Crashlytics already collected. The app itself does not change, and Tugra only reads.

You need, in the Google Cloud project of the Firebase app:

1. the **Firebase Crashlytics API** enabled;
2. a service account with the role **Firebase Crashlytics Viewer** and nothing else;
3. a JSON key of that account.

Under **Errors**, choose **Connect a mobile app** (later on it is under *Sources*) and enter the app id of Firebase (`1:1234567890:android:0a1b2c3d4e5f`) and the key. The key is stored encrypted and never shown again. Connecting needs the permission for integrations.

- The first read starts within a minute and goes back 30 days. Then Tugra reads every 15 minutes, and once a day the last 30 days again, because a phone reports a crash only when the app is next opened.
- One read makes at most 21 requests. When there are more groups than fit in them, the rarest are left out.
- Crashlytics decides what is the same error; Tugra takes its groups as they are, with the link to each.
- When a group is closed or muted in Crashlytics, or opened again there, it changes in Tugra too, within a day and as long as it had an error in the last 30 days. What you resolve in Tugra stays in Tugra; nothing is written to Crashlytics.
- Tugra keeps up to five examples of a group, not every event.
- When a read fails, the source says why, such as a key that is no longer accepted, a missing role or too many requests. Tugra tries again later and waits longer each time, for as long as Google asked for. *Check now* tries at once, except when Google asked to wait.

## Alerts

Tugra tells you about an error in three cases:

- it happens **for the first time**;
- it **comes back** after it was resolved;
- it happens **much more often than usual**: at least 20 times in a day and at least five times the average of the seven days before. An error that is known for less than three days has no usual number yet. The same error is reported for this once a week at most, and not in the week after it came back.

Which channels get them is set under *Notifications*: choose the category *Errors of apps*, or single events. Existing channels do not get them until you do. On the page of a source you choose which of the three cases are announced.

- **One error, one alert.** It is not repeated while the error is open. When it is resolved or ignored, everybody who was told hears that it is over. Resolved before anybody was told, it is not mentioned at all.
- **I am on it** on the page of an error stops everything that would still be sent about it, until it is resolved and comes back.
- **If nobody takes it**, up to five more channels are told, each after the minutes you choose, also when they are not subscribed. Set them on the page of the source.
- **Many at once are one message.** When more than five errors of one source are to be announced in the same minute, one message says how many and names a few. PagerDuty and Opsgenie open one incident for such messages of a source, and it closes when all errors of the source that were announced are over.
- **Planned maintenance** of the whole team, or of the server an app runs on, holds the alerts back. What is still open at its end is announced then. See [Alerts](alerting.md). For a connected service only maintenance of the whole team counts.
- Quiet hours, the alert level and the limits of a channel apply as for every other alert. A crash or a freeze is critical, any other error is a warning.
- What a service had collected before you connected it is not announced.
- An alert that is not sent yet when the hub restarts is sent afterwards. Channels that could not take it are tried again.

An alert holds the name of the error, where it was thrown, the service, the release and the name of the source. The message of the error is never in it, because it can speak of a person. An error without a name of its own is announced as "An error without a name".

## What makes two errors the same

For errors that an app sends by itself: the type and the functions of your app it went through, not the message and not the line numbers. Code that only moved stays the same error. Two services are kept apart. Stack traces of JavaScript, Python, Java and Kotlin, Swift and Dart are read. For any other the type and the message are used, without the numbers and ids in them.

## What is kept, and what is not

- Of each group its numbers, for 13 months, and up to five examples, for 30 days unless you choose otherwise.
- E-mail addresses, phone numbers, public IP addresses, card numbers, IBANs and the values of the app's variables are hidden in messages, stack traces and attributes before anything is stored. The names of the release, the commit, the environment and the service are kept as the app gives them, so put no secret there.
- Values that the app attached are left out. You can allow single ones by name.
- Of the person who had the error (`user.id`), only a digest. With it you can delete the examples one person left: on the page of the source, or with `POST /errors/sources/:id/forget`.

## Limits

- 2,000 groups for each source. Beyond that, new ones are not opened and the source says how many errors were left out.
- 500 errors in one request, 500 of one app that wait to be counted (they are counted every five seconds), and 3,000 a minute for each app. The rest is added to the number of errors that were left out; when a request is sent again, its rest is added again. Traces and logs are taken as before.
- An error appears a few seconds after it was sent. A crash of the hub loses the ones that wait. Errors that cannot be written for five minutes are given up and counted as left out.

## Who can see it

Members who can see the logs of the app. For a service that is connected to a team: members who can see logs, except those with chosen projects. An API token needs `read:logs` to read, `write` too to resolve and to take an error, and `admin` to delete the examples of a person.
