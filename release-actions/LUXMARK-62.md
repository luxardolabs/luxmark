For whoever cuts the release:

- `make release` runs `make check` first and refuses a red leg the change log does not record. While LUXMARK-66 is open, the change log needs a `## Known reds` item for the `lint` leg, with the owner's approval to ship it.
- Before `make prod-deploy`, the main checkout needs a gitignored `.env.prod` whose one line is `TAG=<the version prod runs>` (`Makefile.local.example` describes it).
