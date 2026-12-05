package com.tacosgavilan.pos

/**
 * Thread-safe brute-force protection for the Gavilan Guardian Manager PIN.
 * Enforces a 30-second cooldown after 5 consecutive failed attempts and resets
 * cleanly upon valid PIN entry or explicit ADB technician intent.
 */
class PinAttemptGuard(
    private val maxAttempts: Int = DEFAULT_MAX_ATTEMPTS,
    private val lockoutDurationMs: Long = DEFAULT_LOCKOUT_DURATION_MS
) {
    companion object {
        const val DEFAULT_MAX_ATTEMPTS = 5
        const val DEFAULT_LOCKOUT_DURATION_MS = 30_000L
    }

    data class FailureResult(
        val failedAttempts: Int,
        val maxAttempts: Int,
        val lockedOut: Boolean,
        val remainingLockoutMs: Long
    )

    private var failedAttempts: Int = 0
    private var lockedUntilMs: Long = 0L

    @Synchronized
    fun getRemainingLockoutMs(nowMs: Long = System.currentTimeMillis()): Long {
        if (lockedUntilMs <= 0L) return 0L
        val remaining = lockedUntilMs - nowMs
        if (remaining <= 0L) {
            lockedUntilMs = 0L
            return 0L
        }
        return remaining
    }

    @Synchronized
    fun isLockedOut(nowMs: Long = System.currentTimeMillis()): Boolean =
        getRemainingLockoutMs(nowMs) > 0L

    @Synchronized
    fun recordFailedAttempt(nowMs: Long = System.currentTimeMillis()): FailureResult {
        val existingLock = getRemainingLockoutMs(nowMs)
        if (existingLock > 0L) {
            return FailureResult(
                failedAttempts = maxAttempts,
                maxAttempts = maxAttempts,
                lockedOut = true,
                remainingLockoutMs = existingLock
            )
        }
        failedAttempts += 1
        return if (failedAttempts >= maxAttempts) {
            lockedUntilMs = nowMs + lockoutDurationMs
            failedAttempts = 0
            FailureResult(
                failedAttempts = maxAttempts,
                maxAttempts = maxAttempts,
                lockedOut = true,
                remainingLockoutMs = lockoutDurationMs
            )
        } else {
            FailureResult(
                failedAttempts = failedAttempts,
                maxAttempts = maxAttempts,
                lockedOut = false,
                remainingLockoutMs = 0L
            )
        }
    }

    @Synchronized
    fun reset() {
        failedAttempts = 0
        lockedUntilMs = 0L
    }
}
