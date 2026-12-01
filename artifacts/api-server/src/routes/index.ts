import { Router, type IRouter } from "express";
import healthRouter from "./health";
import proofpadRouter from "./proofpad";

const router: IRouter = Router();

router.use(healthRouter);
router.use(proofpadRouter);

export default router;
