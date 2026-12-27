import ApiError from "../utils/ApiError.js";

const validate = (schema) => (req, res, next) => {
    const result = schema.safeParse({
        body: req.body,
        query: req.query,
        params: req.params,
    });
    if (!result.success) {
        const details = result.error.issues.map(issue =>
            `${issue.path.join(".")}: ${issue.message}`
        ).join(" | ");
        throw new ApiError(400, `Schema Validation Failed: ${details}`);
    }
    return next();
};

export default validate;
