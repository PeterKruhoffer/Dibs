CREATE TABLE companies (id TEXT PRIMARY KEY);
CREATE TABLE api_keys (
  digest TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id)
);
CREATE INDEX api_keys_company ON api_keys(company_id);
