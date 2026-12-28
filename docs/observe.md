# Observe: traces, logs and metrics of your apps

An app that uses [OpenTelemetry](https://opentelemetry.io/docs/languages/) can send what it measures to Tugra. The hub receives it, keeps it in an S3 bucket of yours and shows it on the app's **Observe** tab. There is no extra container to run, and nothing is collected until you turn it on for an app.

## Turn it on

You need:

- `HUB_PUBLIC_URL` set on the hub, so that apps can reach it.
- An S3 destination (**Destinations**) that the hub itself can reach. The hub writes and reads a small test file before it turns collecting on.
- An OpenTelemetry SDK in the app. Tugra does not add one.

Open the app, go to **Observe**, choose the destination, how many days and how many MB to keep, and select **Turn on**. Then deploy the app once: the deploy gives it these variables, which every OpenTelemetry SDK reads.

| Variable | Value |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `https://your-hub/webhooks/otlp` |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` |
| `OTEL_EXPORTER_OTLP_HEADERS` | `x-tugra-token=…` |

If the app already has a variable that starts with `OTEL_EXPORTER_OTLP_`, Tugra adds none of them.

A **compose app** has to pass the variables on to the services that should send:

```yaml
services:
  api:
    environment:
      OTEL_SERVICE_NAME: api
      OTEL_EXPORTER_OTLP_ENDPOINT: ${OTEL_EXPORTER_OTLP_ENDPOINT}
      OTEL_EXPORTER_OTLP_PROTOCOL: ${OTEL_EXPORTER_OTLP_PROTOCOL}
      OTEL_EXPORTER_OTLP_HEADERS: ${OTEL_EXPORTER_OTLP_HEADERS}
```

Set `OTEL_SERVICE_NAME` when an app has more than one service. Without it the data appears under the app's name.

## What is kept, and where

- Compressed files under `tugra-observe/` in the bucket, one per app, signal and few minutes. If the destination encrypts backups, these files are encrypted with the same key.
- The oldest data is deleted when the days or the MB you chose are reached. When you delete an app, its files are deleted too. While an app exists but its settings are missing, or their days or size are not valid, Tugra deletes nothing of it and stores nothing new; the *Observe* tab says so until you save the settings again. When you delete the destination in Tugra, the files stay in the bucket.
- When you choose another destination, new data goes there. What is in the old one is still shown and still deleted in time, as long as Tugra can reach it.
- When a file could not be stored, the *Observe* tab says why and when it is tried again. A store that cannot be reached, or that answers `429` or an error of its own, is tried after about a minute and then twice as late each time, up to 30 minutes. A store that refuses the file (wrong key, no permission, no bucket) is asked again about every 30 minutes, or within a minute after you corrected the destination.
- When you choose another destination while the answer to a write is still missing, Tugra first looks whether the former store has the file. If that store cannot say within 30 minutes, the data goes to the new one, and the first file is deleted when its store can be reached again.
- When the store cannot be reached for long, Tugra gives up what waits in memory for that app rather than refuse data of other apps. The *Observe* tab says that storing fails.
- The values of the app's variables, passwords in addresses, bearer tokens, and fields with a name like `password` or `cookie` are hidden before anything is stored. So are e-mail addresses, phone numbers, public IP addresses, card numbers and IBANs in names, units, messages and attributes. A number or a yes/no is hidden when its name says it is a secret; counts such as `gen_ai.usage.input_tokens` stay. The name of a service stays readable unless it carries such data itself. A secret your app writes in another form (encoded, or split) cannot be recognised, so do not record secrets in the first place.

## Errors

Errors in this data are also counted and grouped. See [Errors](errors.md).

## Limits

- OTLP over HTTP, as protobuf or JSON, plain or gzip. gRPC is not supported.
- One request can have 4 MB, and one app can send 30 MB a minute. The hub answers `429` or `503` beyond that and SDKs send again.
- One request can hold at most 50,000 spans or log records, or 150,000 metric points; 8 MB once unpacked; and 12 MB as Tugra keeps it, which long names and many attributes reach sooner. The hub answers `413` beyond that, keeps nothing of the request, and SDKs do not send it again: export more often, or with fewer attributes per metric.
- New data waits up to five minutes in the hub's memory before it is written. You see it at once, a normal restart writes it, a crash of the hub loses it.
- Views of up to an hour are read again every 30 seconds, longer ones when you select **Refresh**.
- One view covers up to 24 hours. When there is more data than a view reads, it says how far back it goes.

## Who can see it

Members who can see the app's logs. An API token needs `read:logs` to read, `deploy` to change the settings and `read:secrets` to see the sending token. The sending token can only send data for its own app; **New token** replaces it at once.

## Stop a sender

**New token** and turning collecting off count for every request that arrives after they were saved, also when several copies of the hub run: the old token gets `401`, and a valid one of an app that is turned off gets `403`. Each request is checked against the database. While the database cannot be reached the hub answers `503` and SDKs send again. A request that was let in before may still end and be stored. After **New token**, deploy the app once so that it sends with the new one.
