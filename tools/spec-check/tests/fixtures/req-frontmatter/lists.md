---
id: REQ-6
title: Lists
status: proposed
products: [ example , "all", 'other' ]
decisions:
  - https://tracker.example.com/d/1
  - "b, c"   # quoted keeps the comma
  -   spaced   # trailing comment
verified_by: []
gaps: [a, , b]
nested: [[a], b]
tags: [x # not a comment inside brackets]
products_block:
- one
- two
---
Body without a blank line.
