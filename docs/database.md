# Database roles

Migrations create two roles. Neither role is given a password in the migration files.

`fuel_migrator` owns the tables, sequences, types, and trigger functions. It is the only role that should run migrations. It is created `NOLOGIN`. Production sets `LOGIN` and a password in the host secret store, then points the migration command at that role.

`fuel_app` is the role the API connects as. It can `SELECT`, `INSERT`, and `UPDATE` the working tables (`users`, `vehicles`, `fuel_slips`, `engen_credit`, `notification_outbox`). It can `SELECT` and `INSERT` on `audit_log` only. It has no `DELETE` and no `TRUNCATE` on any table. It also has `REFERENCES` on `users` and `vehicles`, because an insert into `fuel_slips` checks those foreign keys.

`audit_log` has a trigger that raises an exception on `UPDATE` and `DELETE`. That still fires for the table owner. A grant change cannot turn the history into a table that can be edited.

`fuel_slips.business_date` is filled by a trigger from `slip_at` in `Africa/Johannesburg`. It is not a generated column. `timestamptz AT TIME ZONE 'Africa/Johannesburg'` is `STABLE`, not `IMMUTABLE`, and PostgreSQL only allows `IMMUTABLE` functions in a generated column.

Records are not removed. A user is deactivated, a slip or a credit row is voided, and the audit log is append-only.

## Indexes and the query each one serves

| Index                              | Query                                                                                                                                               |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fuel_slips_totals_idx`            | Sum of amount for a business date and fuel type, ignoring voided slips. Includes amount, driver, vehicle, and status so the total can be index-only |
| `fuel_slips_driver_list_idx`       | One driver's slips, newest upload first, keyset pagination                                                                                          |
| `fuel_slips_latest_idx`            | Finance latest-slips list                                                                                                                           |
| `fuel_slips_vehicle_date_idx`      | One vehicle's slips on a business date                                                                                                              |
| `fuel_slips_photo_checksum_idx`    | Duplicate photo check                                                                                                                               |
| `fuel_slips_likely_duplicate_idx`  | Same driver, same South African day, same amount                                                                                                    |
| `fuel_slips_amount_idx`            | Search by amount                                                                                                                                    |
| `fuel_slips_review_queue_idx`      | Slips still in `submitted` and not voided, oldest upload first                                                                                      |
| `fuel_slips_vehicle_latest_idx`    | One vehicle's slips, newest upload first                                                                                                            |
| `vehicles_registration_key`        | One row per plate                                                                                                                                   |
| `engen_credit_effective_idx`       | Latest credit by effective date                                                                                                                     |
| `audit_log_entity_idx`             | History of one record                                                                                                                               |
| `audit_log_actor_idx`              | History of one person                                                                                                                               |
| `audit_log_at_idx`                 | Newest audit events                                                                                                                                 |
| `notification_outbox_pending_idx`  | Pending emails by next attempt                                                                                                                      |
| `users_list_idx`                   | Admin user list, newest first, keyset pagination                                                                                                    |
| `vehicles_list_idx`                | Admin vehicle list, newest first, keyset pagination                                                                                                 |
| `vehicles_active_registration_idx` | Active plates in alphabetical order for the submit form                                                                                             |

`fuel_slip_review_tally` holds the number of slips still waiting for review. The badge reads that one row. A trigger on `fuel_slips` keeps it aligned when a slip is inserted, voided, or moved out of `submitted`. The trigger runs at commit, so a rolled-back slip does not change the count and the tally row is not held for the rest of the transaction.

The schema test turns sequential scans off and checks that the totals query, the driver list, the admin user list, and the active-plate list use `fuel_slips_totals_idx`, `fuel_slips_driver_list_idx`, `users_list_idx`, and `vehicles_active_registration_idx`.
