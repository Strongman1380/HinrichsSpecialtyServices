// Fail closed until production publication and rollback share the private SSH lease.
console.error('Full-stack release is disabled until scoped target ownership and coordinated recovery are verified.');
process.exitCode = 1;
