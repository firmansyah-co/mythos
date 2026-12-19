# MythOS GitHub Pages

The [published site](https://firmansyah-co.github.io/mythos/) combines the hand-written operator
guides in this directory with a [searchable library](https://firmansyah-co.github.io/mythos/reference.html)
rendered from tracked Markdown in `docs/` and `specs/`. Edit a reference once, in its source file.
The build keeps the original hierarchy, Markdown downloads, older bookmark paths, and links back
to repository code. The root agent and contribution instructions stay in the repository.

## Local verification

Use Python 3.10 or later, Git and Pandoc with the GFM reader. Run these commands at the repository
root. Stage new inputs first so the generator can see them in Git's file inventory.

```sh
python3 scripts/test-pages.py
python3 scripts/build-pages.py
python3 -m http.server 8088 --bind 127.0.0.1 --directory target/pages
```

Open [the local library](http://127.0.0.1:8088/reference.html). Try a tag URI topic or an ADR
number, open a reference and follow its source download. With JavaScript disabled, open any
category to browse its links. The builder checks local targets and anchors on every HTML page.
It does not contact external hosts.

The workflow builds each relevant PR independently. Deployment runs from `dev` using GitHub
Actions as the Pages source. A successful PR build verifies the candidate artifact. After merge
check the deployment job and fetch the public page to confirm publication.
