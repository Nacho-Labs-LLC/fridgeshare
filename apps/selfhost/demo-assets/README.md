# Demo photo sources

Bundled, resized JPEGs for the FridgeShare sample board. They are served locally; visiting the demo does not contact Unsplash. These photos are third-party assets under the [Unsplash License](https://unsplash.com/license), not the repository's MIT code license. Unsplash permits free download, modification, distribution and commercial/noncommercial use; no attribution is required.

- `cat.jpg`: https://images.unsplash.com/photo-1514888286974-6c03e2ca1dba?w=640&h=480&fit=crop&q=82&fm=jpg — black-and-white cat peeking over a wooden ledge.
- `dog.jpg`: https://images.unsplash.com/photo-1552053831-71594a27632d?w=640&h=480&fit=crop&q=82&fm=jpg — golden dog holding a yellow flower.

Seed photos live outside visitor-upload storage, so demo resets do not delete them. Only these exact two filenames are exposed by the demo-asset HTTP route; this directory is not publicly browsable.
