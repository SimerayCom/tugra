/** A time as PostgreSQL reads it for a `timestamp` column (they hold UTC), whatever the session's time zone. Use with `::timestamp`. */
export const utcTimestamp = (at: Date): string => at.toISOString().slice(0, 23).replace("T", " ");
