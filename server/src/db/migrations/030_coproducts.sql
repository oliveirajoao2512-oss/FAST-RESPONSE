-- Co-produtos (João, 01/12/2026): PNs made in the same shot of a family mould. The main PN carries the machine time;
-- each co-product comes out together with it (quantity per shot as in the company list, usually 1).
CREATE TABLE coproducts (
  main_pn text NOT NULL,
  co_pn text NOT NULL,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (main_pn, co_pn),
  CHECK (main_pn <> co_pn)
);
CREATE INDEX coproducts_co_idx ON coproducts (co_pn);
ALTER TABLE coproducts ENABLE ROW LEVEL SECURITY;
