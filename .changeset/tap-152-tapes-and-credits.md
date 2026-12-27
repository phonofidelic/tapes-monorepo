---
'@tapes-monorepo/provenance': minor
'@tapes-monorepo/core': minor
---

A band can now assemble takes into a tape and have everyone credited co-sign the credits.

Two signed statements carry it. `tapes/tape@1` holds a title, optional notes, the takes' claim addresses in running order, and one credit per person with their name and what they did. The person who assembles it signs it with their person key. `tapes/tape-confirm@1` is how each credited person stands behind those credits: it names the tape's address and the signer's person key, the way a receipt points at a claim.

A confirmation names only the address, and that is enough. An address is the hash of the whole signed tape, so confirming it stands behind the title, the notes, the running order and every name printed on it. Editing a tape signs a new one at a new address, which is what drops the confirmations of the version that changed.

`verifyTapeStatements` reports which credits have been co-signed. It anchors on the address the document points at, so a second tape statement listed by a peer cannot stand in for it. The assembler's signature counts as their own confirmation when they are credited. Unlike the recording verifier it keeps the verified tape whatever else failed, because a tape's statement is the tape.

In the Library, a guest picks takes in the order it wants them, fills in a title and credits, and signs. Bandmates see the tape with each credit marked confirmed or unconfirmed, and can confirm it or ask for changes. A request for changes is unsigned, and the UI says so. Only a person key can confirm, so a device the host merely vouched for is asked to bring its person key back first.

`ClaimedRecording` gains `claimAddress`, since a tape's running order names takes by claim address and that cannot be read off the peer-editable document. `MAX_STATEMENT_BYTES` moves into the provenance package, because a tape is the one statement a person can sign too big for a host to take.

Assembling is guest-only for now: the desktop host holds a host key, not a person key, so it shows tapes read-only.
