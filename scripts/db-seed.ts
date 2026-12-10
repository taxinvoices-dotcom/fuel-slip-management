/**
 * WHY: db:seed is reserved beside db:migrate. Seeding fake drivers now, before the tables exist,
 * would fail in a way that looks like a broken database rather than an empty project.
 */
console.log('Nothing to seed yet. Dev users are added with the database schema.');
