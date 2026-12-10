-- Up Migration

-- WHY: email comparison must ignore letter case. Two rows for Ndabe@ and ndabe@ would be two accounts for one person.
CREATE EXTENSION IF NOT EXISTS citext;

-- WHY: a role is a closed set. A free-text role would let a request invent access the server never checks for.
CREATE TYPE user_role AS ENUM ('driver', 'finance', 'admin');

-- WHY: petrol and diesel are the only fuels on an Engen slip. Anything else must fail at insert, not in a later total.
CREATE TYPE fuel_type AS ENUM ('petrol', 'diesel');

-- WHY: a slip moves through review. A new status has to be added here, so a typo cannot become a queue of its own.
CREATE TYPE slip_status AS ENUM ('submitted', 'verified', 'queried');

-- WHY: a top-up is money paid to Engen, and a balance is the figure finance compares with the slips. Mixing the words in free text would add them together.
CREATE TYPE credit_type AS ENUM ('top_up', 'balance');

-- Down Migration

DROP TYPE IF EXISTS credit_type;
DROP TYPE IF EXISTS slip_status;
DROP TYPE IF EXISTS fuel_type;
DROP TYPE IF EXISTS user_role;
DROP EXTENSION IF EXISTS citext;
