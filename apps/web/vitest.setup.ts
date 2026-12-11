import "@testing-library/jest-dom/vitest";
import { configure } from "@testing-library/react";

// A screen that settles after chained requests can need more than the 1 s default on a loaded CI runner (the whole web
// suite takes ~11 minutes there). This only lengthens how long a query that has not found its element keeps retrying;
// every assertion is unchanged, and an element that never appears still fails.
configure({ asyncUtilTimeout: 5000 });
