The web client's `axios` is upgraded to 1.23.0 to clear GHSA-6746-99mh-37fc (a prototype-polluted unsubscribe could raise an uncaught exception in fetch signal cleanup).
