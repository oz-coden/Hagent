#!/usr/bin/env node
import { create } from "./index.js";

if (import.meta.main)
  create(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Error ? e.message : "Setup failed");
    process.exitCode = 1;
  });
