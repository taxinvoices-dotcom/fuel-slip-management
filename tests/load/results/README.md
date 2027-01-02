# Load-test results

k6 writes summary JSON and the upload key log into this folder. Those files stay on the machine that ran the test. They are large, they go stale as soon as the next run starts, and they are not committed.

Keep this README and `.gitkeep`. Copy the p95 and the error rate into `docs/performance.md` after a full run.
