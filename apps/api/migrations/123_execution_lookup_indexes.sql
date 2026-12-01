-- Recovery starts from unfinished jobs. Job retention uses the same lookup for cascades.
CREATE INDEX execution_dispatch_intents_job ON execution_dispatch_intents(job_id);

-- Guest settlement sums a submission's attempts. Submission retention also cascades here.
CREATE INDEX execution_attempt_usage_submission ON execution_attempt_usage(submission_id);

-- A submission delete clears a winning reference, which exists only for some matches.
CREATE INDEX matches_review_winning_submission ON matches(review_winning_submission_id)
  WHERE review_winning_submission_id IS NOT NULL;
