; Failure taxonomy and retry arithmetic for issue #22.
;
; This is an integer model of the pure decision core in src/failures:
;   * HTTP statuses are mathematical integers (not IEEE doubles), because the
;     implementation admits only finite numeric statuses and the integration
;     boundary receives integral HTTP statuses.
;   * retry inputs are epoch milliseconds in [0, 2^53-1], matching the
;     implementation's sanitizer and ForgeRelay's integer-ms time invariant.
;   * absent optional constraints are encoded as 0. Since all lower bounds are
;     non-negative, 0 imposes no additional constraint.
;
; Every check is stated as a would-be counterexample with free constants.
; `unsat` therefore means no counterexample exists for all values in the
; stated domain. Expected: 15 x unsat. See failures-broken.smt2 for the
; non-vacuity check.

(set-logic QF_LIA)

; Kind encoding. NONE is the undefined result for statuses below 400.
(define-fun NONE () Int (- 0 1))
(define-fun RATE_LIMITED () Int 0)
(define-fun NETWORK () Int 1)
(define-fun TIMEOUT_KIND () Int 2)
(define-fun UPSTREAM_UNAVAILABLE () Int 3)
(define-fun AUTHENTICATION () Int 4)
(define-fun FORBIDDEN () Int 5)
(define-fun NOT_FOUND () Int 6)
(define-fun CONFLICT () Int 7)
(define-fun VALIDATION () Int 8)
(define-fun INTERNAL () Int 9)

(define-fun http-kind ((s Int) (signal Bool)) Int
  (ite (< s 400)
    NONE
    (ite (or (= s 429) (and (= s 403) signal))
      RATE_LIMITED
      (ite (= s 401)
        AUTHENTICATION
        (ite (= s 403)
          FORBIDDEN
          (ite (or (= s 404) (= s 410))
            NOT_FOUND
            (ite (= s 409)
              CONFLICT
              (ite (>= s 500)
                UPSTREAM_UNAVAILABLE
                VALIDATION))))))))

(define-fun valid-kind ((k Int)) Bool
  (and (<= 0 k) (<= k 9)))
(define-fun permanent ((k Int)) Bool
  (or (= k AUTHENTICATION) (= k FORBIDDEN) (= k NOT_FOUND)
      (= k CONFLICT) (= k VALIDATION)))
(define-fun transient ((k Int)) Bool
  (or (= k RATE_LIMITED) (= k NETWORK) (= k TIMEOUT_KIND)
      (= k UPSTREAM_UNAVAILABLE) (= k INTERNAL)))

(declare-fun s () Int)
(declare-fun signal () Bool)
(declare-fun signal2 () Bool)

; P1: 429, or 403 with a rate-limit signal, is rateLimited.
(push)
(echo "P1 rate-limit status")
(assert (and (or (= s 429) (and (= s 403) signal))
             (not (= (http-kind s signal) RATE_LIMITED))))
(check-sat)
(pop)

; P2: 403 without a rate-limit signal is a real forbidden failure.
(push)
(echo "P2 plain 403")
(assert (and (= s 403) (not signal)
             (not (= (http-kind s signal) FORBIDDEN))))
(check-sat)
(pop)

; P3: 401 is authentication.
(push)
(echo "P3 authentication")
(assert (and (= s 401)
             (not (= (http-kind s signal) AUTHENTICATION))))
(check-sat)
(pop)

; P4: 404 and 410 are notFound.
(push)
(echo "P4 notFound")
(assert (and (or (= s 404) (= s 410))
             (not (= (http-kind s signal) NOT_FOUND))))
(check-sat)
(pop)

; P5: 409 is conflict.
(push)
(echo "P5 conflict")
(assert (and (= s 409)
             (not (= (http-kind s signal) CONFLICT))))
(check-sat)
(pop)

; P6: every other 4xx is validation.
(push)
(echo "P6 validation")
(assert (and (>= s 400) (< s 500)
             (not (= s 401)) (not (= s 403)) (not (= s 404))
             (not (= s 410)) (not (= s 409)) (not (= s 429))
             (not (= (http-kind s signal) VALIDATION))))
(check-sat)
(pop)

; P7: every status >= 500 is upstreamUnavailable.
(push)
(echo "P7 upstreamUnavailable")
(assert (and (>= s 500)
             (not (= (http-kind s signal) UPSTREAM_UNAVAILABLE))))
(check-sat)
(pop)

; P8: statuses below 400 have no failure classification.
(push)
(echo "P8 below 400")
(assert (and (< s 400)
             (not (= (http-kind s signal) NONE))))
(check-sat)
(pop)

; P9: the rate-limit signal only affects 403.
(push)
(echo "P9 signal scope")
(assert (and (not (= s 403))
             (not (= (http-kind s signal) (http-kind s signal2)))))
(check-sat)
(pop)

; P10: valid kinds partition exactly into permanent and transient.
(declare-fun k () Int)
(push)
(echo "P10 kind partition")
(assert (and (valid-kind k)
             (or (and (permanent k) (transient k))
                 (and (not (permanent k)) (not (transient k))))))
(check-sat)
(pop)

; Retry arithmetic. MAX_SAFE is 2^53-1, ForgeRelay's integer-ms bound.
(define-fun MAX_SAFE () Int 9007199254740991)
(define-fun max2 ((x Int) (y Int)) Int
  (ite (>= x y) x y))
(define-fun retry-delay ((relative Int) (absolute Int) (now Int)) Int
  (max2 relative (max2 0 (- absolute now))))
(define-fun valid-time ((x Int)) Bool
  (and (<= 0 x) (<= x MAX_SAFE)))

(declare-fun relative () Int)
(declare-fun absolute () Int)
(declare-fun now () Int)
(define-fun domain () Bool
  (and (valid-time relative) (valid-time absolute) (valid-time now)))
(define-fun delay-value () Int
  (retry-delay relative absolute now))

; P11: delay is never negative.
(push)
(echo "P11 nonnegative delay")
(assert (and domain (< delay-value 0)))
(check-sat)
(pop)

; P12: delay obeys the relative lower bound.
(push)
(echo "P12 relative lower bound")
(assert (and domain (< delay-value relative)))
(check-sat)
(pop)

; P13: when the absolute bound is in the future, delay obeys it too.
(push)
(echo "P13 absolute lower bound")
(assert (and domain (>= absolute now) (< delay-value (- absolute now))))
(check-sat)
(pop)

; P14: delay is the earliest lower bound satisfying both constraints: no
; smaller non-negative integer can satisfy both. This is the minimality half
; of `delay = max(relative, max(0, absolute-now))`.
(declare-fun smaller () Int)
(push)
(echo "P14 minimal delay")
(assert (and domain
             (<= 0 smaller)
             (<= relative smaller)
             (<= (- absolute now) smaller)
             (< smaller delay-value)))
(check-sat)
(pop)

; P15: safe integer inputs cannot produce a delay above the safe integer-ms bound.
(push)
(echo "P15 safe upper bound")
(assert (and domain (> delay-value MAX_SAFE)))
(check-sat)
(pop)
