# Classify concluded CI failures

The supervised check reported red on $INPUTS.head for the exact pull request
$INPUTS.pr. Use only the selected $INPUTS.source. Confirm the pull request is
still open and names this same head before judging or changing its draft state.
Read the failing job logs and the checks on the base. Record the failed
checks, paths, run links, and whether the paths were changed or made
reachable by the diff in `$ARTIFACTS_DIR/ci.md`.

Return `pr_caused` for a change-related or unclassified failure and `other`
for a verified independent failure. Put the exact red pull request back into
draft and verify the draft state. If the head moved, the checks are pending
again or the evidence is unavailable, leave the pull request alone and return
`other` with the evidence that prevented a judgment. Never push, start a
rerun, or wait in this node. Return `rerun: none` and the evidence summary.
