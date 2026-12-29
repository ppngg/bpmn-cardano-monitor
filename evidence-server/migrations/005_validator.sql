-- Which of our validators the process id was derived from. 'unknown': none of them, so the steps are
-- not known to have followed the rules. Null until the process is read from the chain again.
ALTER TABLE processes ADD COLUMN validator TEXT CHECK (validator IN ('v1', 'v2', 'unknown'));
