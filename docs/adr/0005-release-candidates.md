# Keep release candidates independent of moving branches

Pausing development during full verification simplifies coordination but delays unrelated work. The factory can freeze a candidate at a specific commit while development continues, recording its artifact digests, configuration version, and verification results. Where the platform supports it, staging and production use the same immutable artifacts so that rebuilding cannot change what ships.
