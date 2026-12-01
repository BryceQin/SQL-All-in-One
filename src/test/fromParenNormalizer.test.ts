import * as assert from "assert";
import { removeRedundantFromParens } from "../formatter/FromParenNormalizer";
import { format } from "../formatter/sqlFormatter";

suite("FromParenNormalizer", () => {
    suite("removeRedundantFromParens", () => {
        test("drops nested left-deep join group parentheses", () => {
            const sql =
                "SELECT 1 FROM (((db.a t1 LEFT JOIN db.b t2 ON t1.m = t2.m) " +
                "LEFT JOIN db.c t3 ON t1.m = t3.m) LEFT JOIN db.d t4 ON t1.m = t4.m)";
            const result = removeRedundantFromParens(sql);
            assert.strictEqual(
                result,
                "SELECT 1 FROM db.a t1 LEFT JOIN db.b t2 ON t1.m = t2.m " +
                    "LEFT JOIN db.c t3 ON t1.m = t3.m LEFT JOIN db.d t4 ON t1.m = t4.m",
            );
        });

        test("preserves derived-table (subquery) parentheses", () => {
            const sql = "SELECT t2.c FROM db.a t1 LEFT JOIN (SELECT db.b.c FROM db.b) t2 ON t1.m = t2.m";
            assert.strictEqual(removeRedundantFromParens(sql), sql);
        });

        test("preserves right-operand join grouping", () => {
            // `a JOIN (b JOIN c)` => dropping the parens would change association,
            // so the group must be kept.
            const sql = "SELECT 1 FROM a JOIN (b JOIN c ON b.m = c.m) ON a.m = b.m";
            assert.strictEqual(removeRedundantFromParens(sql), sql);
        });

        test("does not touch expression parentheses", () => {
            const sql = "SELECT (a + b) * c FROM t WHERE (x = 1 AND y = 2)";
            assert.strictEqual(removeRedundantFromParens(sql), sql);
        });

        test("ignores parentheses inside quotes and comments", () => {
            const sql = ["SELECT '((a JOIN b))' AS s -- ((x JOIN y))", "FROM (SELECT 1) t /* ((p JOIN q)) */"].join("\n");
            assert.strictEqual(removeRedundantFromParens(sql), sql);
        });

        test("is a no-op for SQL without parenthesized join trees", () => {
            const sql = "SELECT a, b FROM t1 JOIN t2 ON t1.id = t2.id WHERE a > 1";
            assert.strictEqual(removeRedundantFromParens(sql), sql);
        });
    });

    suite("format() with redundant FROM parentheses", () => {
        // Regression: node-sql-parser rejects `FROM ((a JOIN b) JOIN c)`, so the
        // formatter used to silently return the input unchanged. It must now
        // normalise and format such statements.
        test("formats nested left-deep join chains", () => {
            const sql =
                "select t1.mon,t2.v from (((db.a t1 left join db.b t2 on ((t1.mon = t2.mon))) " +
                "left join db.c t3 on ((t1.mon = t3.mon))) left join db.d t4 on ((t1.mon = t4.mon)))";
            const result = format(sql, { language: "mysql" });
            assert.notStrictEqual(result.trim(), sql.trim(), "must not fall back to the input");
            assert.ok(result.includes("LEFT JOIN"), "should contain formatted joins");
            assert.ok(!result.includes("((("), "redundant grouping parens should be gone");
        });

        test("keeps derived-table SELECTs intact while formatting", () => {
            const sql =
                "select t1.mon, t2.cnt from ((db.a t1 left join " +
                "(select db.b.mon as mon, count(*) as cnt from db.b group by db.b.mon) t2 " +
                "on ((t1.mon = t2.mon))) left join db.c t3 on ((t1.mon = t3.mon)))";
            const result = format(sql, { language: "mysql" });
            assert.ok(result.includes("COUNT(*)"), "derived-table aggregate should survive");
            assert.ok(result.includes("GROUP BY"), "derived-table GROUP BY should survive");
        });
    });
});
