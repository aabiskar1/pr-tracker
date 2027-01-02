# PR Tracker 1.0.26

You can now follow a refresh, close the popup and reopen it to check progress
or cancel. On an empty dashboard, pull requests appear as they finish loading.
If you already have results, they stay visible until the refresh succeeds.

- **Cancel** stops the current check. Cancelling a custom search also pauses
  automatic checks for that search. Choose **Resume** to continue tracking,
  or **Reset** to return to the default dashboard, even while loading.
- Custom searches now need `is:pr` or `type:pr`. If a saved search needs
  updating, you can edit it or reset it without losing your cached results.
- If GitHub reports more than 100 results for a custom search, PR Tracker
  asks before loading pull request details. Choose **Continue** to approve
  the search for this and future checks until you change it.
- Switching searches no longer triggers new pull request alerts for existing
  matches. New matches on later checks can still trigger notifications.
- After three unchanged background checks, PR Tracker can check every ten
  minutes instead of every five. Activity or a manual refresh brings checks
  back to five minutes. PR Tracker also respects GitHub’s rate limits when
  you switch searches.
