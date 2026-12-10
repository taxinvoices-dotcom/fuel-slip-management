-- Up Migration

CREATE TABLE engen_credit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- WHY: the person who entered the credit stays a user row, so the audit can name them after a rename.
  entered_by uuid NOT NULL REFERENCES users (id),
  type credit_type NOT NULL,
  amount numeric(12, 2) NOT NULL,
  effective_from date NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  -- WHY: a negative credit would invent money the company does not hold at Engen.
  CONSTRAINT engen_credit_amount_non_negative CHECK (amount >= 0),
  -- WHY: a top-up of zero is not a payment. A balance may be zero when the account is empty, so the positive check applies only to top_up.
  CONSTRAINT engen_credit_top_up_positive CHECK (type <> 'top_up' OR amount > 0)
);

-- WHY: finance reads the credit that applies now, which is the latest effective_from and then the latest insert.
CREATE INDEX engen_credit_effective_idx
ON engen_credit (effective_from DESC, created_at DESC);

-- Down Migration

DROP TABLE engen_credit;
