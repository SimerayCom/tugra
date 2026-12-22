-- Set while a conversion of an adopted compose project may leave both copies able to run (null for every existing app)
ALTER TABLE "Application" ADD COLUMN "composeAdoptConvertingAt" TIMESTAMP(3);
