; Deliberately broken variants for non-vacuity. Each check must be SAT:
; if a counterexample were not found, the corresponding property in
; failures.smt2 would be vacuous or would not be testing the real risk.
(set-logic QF_LIA)

(define-fun RATE_LIMITED () Int 0)
(define-fun FORBIDDEN () Int 5)
(define-fun MAX_SAFE () Int 9007199254740991)
(define-fun max2 ((x Int) (y Int)) Int
  (ite (>= x y) x y))

; B1: a broken implementation that ignores the absolute retry bound has a
; counterexample to the absolute lower-bound property.
(define-fun retry-delay-broken ((relative Int) (absolute Int) (now Int)) Int
  (max2 relative 0))
(declare-fun relative () Int)
(declare-fun absolute () Int)
(declare-fun now () Int)
(echo "B1 broken retry ignores absolute bound (expect sat)")
(assert (and (<= 0 relative) (<= relative MAX_SAFE)
             (<= 0 absolute) (<= absolute MAX_SAFE)
             (<= 0 now) (<= now MAX_SAFE)
             (>= absolute now)
             (< (retry-delay-broken relative absolute now) (- absolute now))))
(check-sat)

; B2: a broken implementation that ignores the 403 rate-limit signal has a
; counterexample to the rateLimited classification property.
(declare-fun signal () Bool)
(define-fun broken-403-kind ((signal Bool)) Int FORBIDDEN)
(echo "B2 broken 403 classification ignores signal (expect sat)")
(assert (and signal (not (= (broken-403-kind signal) RATE_LIMITED))))
(check-sat)
